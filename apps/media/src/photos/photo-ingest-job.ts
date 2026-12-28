/**
 * The `photos.ingest` job (ADR 0032): reads up to 32 photos and saves each as soon as it is read,
 * so one that cannot be read keeps no other from being shown. The pictures of an attempt go into a
 * folder of their own, which nothing names until the core takes them, so an attempt that lost its
 * lease shows nothing.
 *
 * What it reports and logs names photos by their ID only: admins read both, and may not know what
 * is in a vault.
 */
import { derivedFolder, photoVersion, versionFolder } from "@lar-media/contracts/photos";
import type { PhotoFacts, PhotoReading, PhotoToRead } from "@lar-media/contracts/models/photos";
import type { PhotoId } from "@lar-media/contracts/ids";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Data, Effect, FileSystem, Match, Result } from "effect";
import { Base64 } from "effect/encoding";

import * as CoreJobs from "../core/core-jobs.ts";
import * as CoreSession from "../core/core-session.ts";
import { leased } from "../core/scan-calls.ts";
import * as MediaConfig from "../media-config.ts";
import * as PhotoFiles from "./photo-files.ts";
import type { PhotoMetadata } from "./photo-metadata.ts";
import * as PhotoMount from "./photo-mount.ts";
import * as PhotoStore from "./photo-store.ts";
import {
  holdBack,
  type OpenedPhoto,
  openOriginal,
  deniedText,
  NoOriginal,
  outcomeOf,
  readOriginals,
} from "./photo-work.ts";

/** Reading a photo met a defect of the server's own code. */
class ReadingBroke extends Data.TaggedError("ReadingBroke")<{}> {}

/** What stopped a photo from being read. */
type Trouble =
  | PhotoFiles.PhotoUnreadable
  | PhotoFiles.PhotoWorkFailed
  | PhotoStore.StoreError
  | ReadingBroke;

/** The server can read no photo now, such as while its disk is full. */
class ServerFault extends Data.TaggedError("ServerFault")<{}> {}

const factsOf = (photo: PhotoFiles.Photo): PhotoFacts => ({
  kind: photo.kind,
  takenAt: photo.takenAt,
  takenOffset: photo.takenOffset,
  takenFrom: photo.takenFrom,
  width: photo.width,
  height: photo.height,
  durationMs: photo.durationMs,
  blur: Base64.encode(photo.blur),
  camera: photo.camera,
  position: photo.position,
  liveId: photo.liveId,
});

const SERVER_FAULT = "work-failed";

/** Why a photo was not read, for the log, without its path. */
const reasonOf = Match.type<Trouble>().pipe(
  Match.tag("PhotoWorkFailed", "PhotoStoreFailed", () => SERVER_FAULT),
  Match.tag("PhotoUnreadable", ({ problem }) => problem),
  Match.tag("NotAPhotoFolder", () => "not-a-folder" as const),
  Match.tag("ReadingBroke", () => "internal-error" as const),
  Match.exhaustive,
);

const orBroke = <A, E, R>(reading: Effect.Effect<A, E, R>): Effect.Effect<A, E | ReadingBroke, R> =>
  reading.pipe(Effect.catchDefect(() => Effect.fail(new ReadingBroke())));

/** Deletes files nothing names any more. What stays behind keeps no photo from being read. */
const tidy = (removal: Effect.Effect<void, PhotoStore.StoreError>) =>
  removal.pipe(Effect.catch((error) => Effect.logWarning("PhotoIngestJob.not_deleted", error)));

/** A photo of the job whose original is open, and its metadata or why it has none. */
interface ReadPhoto extends OpenedPhoto {
  readonly metadata: Result.Result<PhotoMetadata, Trouble>;
}

/** The handler of `photos.ingest`, for the server's `photos` pool. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const config = yield* MediaConfig.Service;
  const files = yield* PhotoFiles.Service;
  const store = yield* PhotoStore.Service;
  const fs = yield* FileSystem.FileSystem;
  const mount = yield* PhotoMount.Service;

  /** Reads the metadata of open originals. */
  const describe = Effect.fnUntraced(function* (opened: ReadonlyArray<OpenedPhoto>) {
    const reading = readOriginals(files, opened).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
    );

    // Of several photos, none is known to be the one that broke it; the core then queues each alone.
    const read = yield* (opened.length === 1 ? orBroke(reading) : reading).pipe(Effect.result);

    return opened.map((one, index): ReadPhoto => {
      const metadata: Result.Result<PhotoMetadata, Trouble> | undefined = Result.isFailure(read)
        ? Result.fail(read.failure)
        : read.success[index];

      if (metadata === undefined) throw new Error("PhotoFiles.read answers for every file");

      return { ...one, metadata };
    });
  });

  return CoreJobs.handler({
    kind: "photos.ingest",
    run: Effect.fn("PhotoIngestJob.run")(function* ({ lease, payload }, report) {
      if (!(yield* mount.usable)) return yield* holdBack(session, lease);

      const { photos, named, gone } = yield* session
        .call(serverFunctions.photosToRead, { lease })
        .pipe(leased);

      const version = photoVersion(payload.batch, lease.attempt);

      yield* Effect.forEach(gone, (id) => tidy(store.remove(derivedFolder(id))), { discard: true });

      /** Deletes what earlier attempts left of a photo, but what someone may be looking at. */
      const dropEarlier = (id: PhotoId) =>
        Effect.forEach(
          named.filter(({ photoId }) => photoId === id),
          ({ versions }) => tidy(store.dropEarlier(id, version, versions)),
          { discard: true },
        );

      const waiting = new Set(photos.map(({ photoId }) => photoId));

      yield* Effect.forEach(
        named.filter(({ photoId }) => !waiting.has(photoId)),
        ({ photoId }) => dropEarlier(photoId),
        { discard: true },
      );

      if (photos.length === 0) return "Nothing left to read";

      const total = photos.length;
      let done = 0;
      let ready = 0;
      let denied = 0;

      /** Deletes what this attempt made of a photo, which nothing names. */
      const discard = (photo: PhotoToRead) =>
        tidy(store.remove(versionFolder(photo.photoId, version)));

      const save = Effect.fnUntraced(function* (photo: PhotoToRead, reading: PhotoReading) {
        const isReady = reading.outcome === "ready";

        // Pictures or an original in another folder say nothing of the photo.
        if (!(yield* mount.usable)) return yield* new ServerFault();

        // Before the core is told, which may not answer: what is left then looks like a photo the
        // server died reading.
        if (!isReady) yield* discard(photo);

        const { taken } = yield* session
          .call(serverFunctions.photosCommit, { lease, photoId: photo.photoId, reading })
          .pipe(
            leased,
            Effect.tapErrorTag("JobStopped", () => discard(photo)),
          );

        if (isReady && taken) ready += 1;
        else if (isReady) yield* discard(photo);

        yield* dropEarlier(photo.photoId);

        done += 1;

        return yield* report({ done, total });
      });

      const saveUnread = (
        photo: PhotoToRead,
        reason: string,
        outcome: Exclude<PhotoReading["outcome"], "ready"> = "failed",
      ) =>
        Effect.logWarning("PhotoIngestJob.unread").pipe(
          Effect.annotateLogs({ photoId: photo.photoId, reason }),
          Effect.andThen(save(photo, { outcome })),
        );

      /** Saves a photo whose original is not as the core has it, or closed to Lar. */
      const saveClosed = (photo: PhotoToRead, error: NoOriginal) => {
        const outcome = outcomeOf(photo, error);

        if (outcome === "denied") denied += 1;

        return saveUnread(photo, error.reason, outcome);
      };

      const readOne = Effect.fnUntraced(function* ({ photo, original, metadata }: ReadPhoto) {
        if (!(yield* store.hasRoom())) return yield* new ServerFault();

        const read = yield* Effect.fromResult(metadata).pipe(
          Effect.flatMap((described) =>
            store
              .begin(photo.photoId, version)
              .pipe(Effect.flatMap((folder) => files.derive(described, folder))),
          ),
          orBroke,
          Effect.result,
        );

        // Asked whatever came of it: a file written to meanwhile fails in any way, or in none.
        if (!(yield* original.unchanged))
          return yield* saveClosed(photo, new NoOriginal({ reason: "moved" }));

        if (Result.isSuccess(read)) {
          return yield* save(photo, { outcome: "ready", facts: factsOf(read.success) });
        }

        const reason = reasonOf(read.failure);

        return yield* reason === SERVER_FAULT ? new ServerFault() : saveUnread(photo, reason);
      });

      const readAll = Effect.gen(function* () {
        if (!(yield* store.hasRoom())) return yield* new ServerFault();

        const [alive, died] = yield* Effect.partition(photos, (photo) =>
          store.died(photo.photoId, version).pipe(
            Effect.orElseSucceed(() => false),
            Effect.flatMap((one) => (one ? Effect.fail(photo) : Effect.succeed(photo))),
          ),
        );

        yield* Effect.forEach(died, (photo) => saveUnread(photo, "server-died"), { discard: true });

        // Reading metadata begins the reading of them all, which only one alone can be blamed for.
        yield* Effect.forEach(
          photos.length === 1 ? alive : [],
          (photo) => store.begin(photo.photoId, version).pipe(Effect.ignore),
          { discard: true },
        );

        const [opened, closed] = yield* Effect.partition(alive, (photo) =>
          openOriginal(photo, store, config).pipe(
            Effect.map((original) => ({ photo, original })),
            Effect.mapError((error) => ({ photo, error })),
          ),
        );

        yield* Effect.forEach(closed, ({ photo, error }) => saveClosed(photo, error), {
          discard: true,
        });
        yield* Effect.forEach(yield* describe(opened), readOne, { discard: true });

        const read = `Read ${String(ready)} of ${String(total)}`;

        return denied === 0 ? read : `${read}, ${deniedText(denied)}`;
      });

      return yield* Effect.scoped(readAll).pipe(
        Effect.ensuring(
          Effect.forEach(photos, (photo) => tidy(store.dropUnfinished(photo.photoId, version)), {
            discard: true,
          }),
        ),
        Effect.catchTag("ServerFault", () => holdBack(session, lease)),
      );
    }),
  });
});
