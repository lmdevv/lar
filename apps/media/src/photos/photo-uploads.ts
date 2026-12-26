/**
 * Uploads into a person's vault (ADR 0032): the bytes wait in `incoming`, and become an original
 * and a photo once all of them are there. The core says whose an upload is and what the vault has;
 * this says what is on the disk, and in which order both change, so that a server killed at any
 * point goes on from what it finds:
 *
 * - Each number of bytes it answers is safely on the disk.
 * - The original is in its place before the core has the photo. An original without a photo belongs
 *   to an upload that is still open, whose next chunk, or whose expiry, finishes it.
 * - The core has a photo only of bytes that are on the photos disk, whose mark is looked at again
 *   right before: a disk that goes away in the middle of a request leaves a folder that is not it.
 * - One request at a time writes or finishes an upload. This server is the only one (ADR 0014), so
 *   the locks are its own.
 */
import { InvalidArgs } from "@lar-media/contracts/errors";
import type { UserId } from "@lar-media/contracts/ids";
import {
  UPLOAD_CHUNK_BYTES,
  type CheckedOriginal,
  type OriginalFile,
  type PhotoFile,
  type UploadCancel,
  type UploadDone,
  type UploadFile,
  type UploadProgress,
  type UploadStart,
} from "@lar-media/contracts/photo-uploads";
import { type Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import { Bytes, EpochMillis } from "@lar-media/contracts/units";
import type { Platform } from "@lar-media/sdk/effect";
import { Clock, Context, Duration, Effect, Fiber, Layer, Schema, Semaphore, Stream } from "effect";

import * as CoreSession from "../core/core-session.ts";
import { leased } from "../core/scan-calls.ts";
import * as PhotoMount from "./photo-mount.ts";
import * as PhotoStore from "./photo-store.ts";

/** Another request is writing or finishing this upload. */
class UploadBusy extends Schema.TaggedError<UploadBusy, { readonly brand: unique symbol }>()(
  "UploadBusy",
  {},
) {
  override get message(): string {
    return "Another request is sending or finishing this upload";
  }
}

/** A chunk does not start where the server's bytes end. */
class UploadMoved extends Schema.TaggedError<UploadMoved, { readonly brand: unique symbol }>()(
  "UploadMoved",
  { offset: Bytes },
) {
  override get message(): string {
    return `The server has ${String(this.offset)} bytes of this file; go on from there`;
  }
}

/** All bytes are there, and are not those the client hashed. */
class UploadDiffers extends Schema.TaggedError<UploadDiffers, { readonly brand: unique symbol }>()(
  "UploadDiffers",
  {},
) {
  override get message(): string {
    return "What arrived is not the file you named; send it again from the start";
  }
}

/** The disk has no room beyond what the server leaves free. */
class UploadsFull extends Schema.TaggedError<UploadsFull, { readonly brand: unique symbol }>()(
  "UploadsFull",
  {},
) {
  override get message(): string {
    return "The server's disk has no room for this file";
  }
}

/** Why an upload did not go on. */
export type UploadError =
  | PhotoMount.WrongPhotosFolder
  | PhotoStore.UploadsApart
  | UploadBusy
  | UploadMoved
  | UploadDiffers
  | UploadsFull
  | InvalidArgs
  | PhotoStore.StoreError
  | Platform.PlatformError;

/** Uploads for callers whose session holds `photos:edit`. */
export interface Interface {
  /** Takes a file into the caller's vault, or finds it there. */
  readonly start: (userId: UserId, file: PhotoFile) => Effect.Effect<UploadStart, UploadError>;
  /**
   * Adds the `length` bytes of `bytes` at `offset` to the caller's upload, and finishes it when they
   * are its last. No bytes answer how far it is, whatever `offset` says, and finish it when all are
   * there.
   */
  readonly add: <E>(
    userId: UserId,
    uploadId: string,
    chunk: {
      readonly offset: number;
      readonly length: number;
      readonly bytes: Stream.Stream<Uint8Array, E>;
    },
  ) => Effect.Effect<UploadProgress, UploadError | E>;
  /**
   * Gives the caller's unfinished upload up: its room is free, and its bytes are gone. One that is
   * done stays so, and answers what it came to.
   */
  readonly cancel: (userId: UserId, uploadId: string) => Effect.Effect<UploadCancel, UploadError>;
  /** Finishes the expired uploads whose bytes are all there, and has the core forget the others. */
  readonly settleExpired: (
    lease: Lease,
  ) => Effect.Effect<void, Effect.Error<ReturnType<typeof leased>>>;
}

/** Uploads into people's vaults. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PhotoUploads",
) {}

/**
 * How long an original may be put in its place after the core said that its upload is there, without
 * asking again. An upload forgotten in between leaves its files on the core's list of unused ones,
 * which are deleted no sooner than `UNUSED_KEPT_MS`, so an original put there meanwhile goes too.
 */
const OPEN_FOR = Duration.minutes(1);

/** How often one finish looks at another original of the vault, each time that it changed meanwhile. */
const CHECKS_MAX = 5;

/** An upload to finish, and when the core said that it is there. */
interface Opened {
  readonly upload: UploadFile;
  /** The original the vault has of the hash its client gave, as far as the core said. */
  readonly match: OriginalFile | null;
  readonly at: number;
}

const make = Effect.gen(function* () {
  const { call } = yield* CoreSession.Service;
  const store = yield* PhotoStore.Service;
  const mount = yield* PhotoMount.Service;
  const scope = yield* Effect.scope;

  const inUse = new Set<string>();

  /**
   * Runs `work` as the one request that writes, finishes, or gives up the person's upload. Someone
   * else who asks for it holds nothing up, and hears from the core that there is no such upload.
   */
  const alone = (userId: UserId, uploadId: string) => {
    const held = `${userId} ${uploadId}`;

    return <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E | UploadBusy, R> =>
      Effect.acquireUseRelease(
        Effect.suspend(() =>
          inUse.has(held) ? Effect.fail(new UploadBusy()) : Effect.sync(() => inUse.add(held)),
        ),
        () => work,
        () => Effect.sync(() => inUse.delete(held)),
      );
  };

  /**
   * Held from a start's look at the disk to the core's answer to it, and while an upload is finished.
   * The core counts the room of the uploads that are open. One that ended in between would count
   * neither as open nor as bytes on the disk, and its room would be promised twice.
   */
  const roomCount = yield* Semaphore.make(1);

  /** Bytes still to be written of the chunks that are let in. */
  let arriving = 0;

  /**
   * Adds a chunk of `length` bytes to an upload when the disk has room for it beside those let in
   * before. What they write between the look at the disk and the decision counts as free, so a few
   * chunks at most may go into the bytes that are left free.
   */
  const append = Effect.fnUntraced(function* <E>(
    uploadId: string,
    length: number,
    bytes: Stream.Stream<Uint8Array, E>,
  ) {
    const spare = yield* store.spare;
    let left = length;

    const written = (count: number) =>
      Effect.sync(() => {
        arriving -= count;
        left -= count;
      });

    return yield* Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (length > spare - arriving) return new UploadsFull();

        arriving += length;

        return Effect.void;
      }),
      () =>
        store.append(
          uploadId,
          Stream.tap(bytes, (part) => written(part.length)),
        ),
      () => Effect.suspend(() => written(left)),
    );
  });

  /** How many of an upload's bytes are there, in its original once that is in place. */
  const bytesOf = Effect.fnUntraced(function* (upload: UploadFile) {
    return (yield* store.isPlaced(upload))
      ? upload.bytes
      : Bytes.make(yield* store.received(upload.uploadId));
  });

  const startCall = (args: typeof serverFunctions.photosUploadStart.args.Type) =>
    call(serverFunctions.photosUploadStart, args);

  const start = Effect.fn("PhotoUploads.start")(function* (
    userId: UserId,
    { sha256: named, ...file }: PhotoFile,
  ) {
    yield* mount.check;

    const answer = yield* roomCount.withPermit(
      Effect.gen(function* () {
        const asked = { ...file, userId, sha256: named ?? null, ...(yield* store.roomForUploads) };

        const ask = Effect.fnUntraced(function* (
          found: CheckedOriginal | null,
          checksLeft: number,
        ): Effect.fn.Return<
          | Exclude<Effect.Success<ReturnType<typeof startCall>>, { readonly kind: "check" }>
          | Extract<UploadStart, { readonly kind: "have" }>,
          UploadError
        > {
          const said = yield* startCall({ ...asked, checked: found });

          if (said.kind !== "check") return said;

          if (checksLeft === 0) return yield* new UploadBusy();

          const whole = yield* store.isPlaced(said.match);

          return whole && said.settled
            ? { kind: "have", photoId: said.photoId, restored: false }
            : yield* ask({ uploadId: said.match.uploadId, whole }, checksLeft - 1);
        });

        return yield* ask(null, CHECKS_MAX);
      }),
    );

    if (answer.kind === "full") return yield* new UploadsFull();

    if (answer.kind === "have") return answer;

    return {
      kind: "send" as const,
      uploadId: answer.upload.uploadId,
      offset: yield* bytesOf(answer.upload),
      chunkBytes: Bytes.make(UPLOAD_CHUNK_BYTES),
    };
  });

  /** The hash of the whole file: of the original when a killed server left it without its photo. */
  const verified = Effect.fnUntraced(function* (upload: UploadFile) {
    const placed = yield* store.isPlaced(upload);

    const sha256 = yield* placed ? store.hashOfOriginal(upload) : store.hashOfPart(upload.uploadId);

    if (upload.sha256 !== null && sha256 !== upload.sha256) {
      yield* store.dropPart(upload.uploadId);

      return yield* new UploadDiffers();
    }

    return sha256;
  });

  /** Makes a photo of an upload whose bytes are all there. */
  const finish = Effect.fn("PhotoUploads.finish")(function* (
    userId: UserId,
    { upload, match: expected, at }: Opened,
  ) {
    const { uploadId } = upload;
    const sha256 = yield* verified(upload);

    /** Puts the original in its place, unless the upload is done or was forgotten meanwhile. */
    const place = Effect.gen(function* () {
      const since = (yield* Clock.currentTimeMillis) - at;

      if (since < 0 || since > Duration.toMillis(OPEN_FOR)) {
        const now = yield* call(serverFunctions.photosUploadOpen, { userId, uploadId });

        if (now.kind === "done") return now;
      }

      yield* store.place(upload);

      return null;
    });

    /**
     * Has the core make the photo, given which original the vault has of these bytes. The upload's
     * own is in its place first, unless that one is whole. When the core knows another by then, all
     * of it is decided again.
     */
    const decide = Effect.fnUntraced(function* (
      match: OriginalFile | null,
      checksLeft: number,
    ): Effect.fn.Return<UploadDone, UploadError> {
      const whole = match !== null && (yield* store.isPlaced(match));

      if (!whole) {
        const done = yield* place;

        if (done !== null) return done;
      }

      // The mark first: the disk may have gone since the request began, or been away and be back,
      // and one of the two meets either.
      yield* mount.check;

      if (!(yield* store.isPlaced(whole ? match : upload))) {
        return yield* new PhotoMount.WrongPhotosFolder();
      }

      const answer = yield* call(serverFunctions.photosUploadCommit, {
        userId,
        uploadId,
        sha256,
        checked: match === null ? null : { uploadId: match.uploadId, whole },
      });

      if (answer.kind === "check") {
        return checksLeft === 0
          ? yield* new UploadBusy()
          : yield* decide(answer.match, checksLeft - 1);
      }

      // Only now: until the core answered, no photo was sure to have these bytes in another file.
      yield* store.dropPart(uploadId);

      return answer;
    });

    return yield* roomCount.withPermit(decide(expected, CHECKS_MAX));
  });

  const add = Effect.fn("PhotoUploads.add")(function* <E>(
    userId: UserId,
    uploadId: string,
    {
      offset,
      length,
      bytes,
    }: Parameters<Interface["add"]>[2] & {
      readonly bytes: Stream.Stream<Uint8Array, E>;
    },
  ) {
    yield* mount.check;

    const written = yield* alone(
      userId,
      uploadId,
    )(
      Effect.gen(function* (): Effect.fn.Return<
        UploadDone | (Opened & { readonly kind: "open"; readonly had: Bytes }),
        UploadError | E
      > {
        const at = yield* Clock.currentTimeMillis;
        const found = yield* call(serverFunctions.photosUploadOpen, { userId, uploadId });

        if (found.kind === "done") return found;

        const had = yield* bytesOf(found.upload);

        if (length === 0) return { ...found, at, had };

        if (offset !== had) return yield* new UploadMoved({ offset: had });

        if (had + length > found.upload.bytes) {
          return yield* new InvalidArgs({
            message: `This file has ${String(found.upload.bytes)} bytes, and the chunk goes past them`,
          });
        }

        yield* append(found.upload.uploadId, length, bytes);

        return { ...found, at, had: Bytes.make(had + length) };
      }),
    );

    if (written.kind === "done") return written;

    const { had } = written;

    if (had < written.upload.bytes) return { kind: "more" as const, offset: had };

    // Hashing a long video takes a while, so a client that leaves meanwhile finds it done.
    return yield* finish(userId, written).pipe(
      alone(userId, uploadId),
      Effect.forkIn(scope),
      Effect.flatMap(Fiber.join),
    );
  });

  const cancel = Effect.fn("PhotoUploads.cancel")(function* (userId: UserId, uploadId: string) {
    yield* mount.check;

    return yield* alone(
      userId,
      uploadId,
    )(
      call(serverFunctions.photosUploadCancel, { userId, uploadId }).pipe(
        // Whatever it came to, its photo's bytes are among the originals.
        Effect.tap(() => store.dropPart(uploadId)),
      ),
    );
  });

  /** Finishes an expired upload whose bytes are all there, or has the core forget it. */
  const settleOne = Effect.fnUntraced(function* (lease: Lease, userId: UserId, opened: Opened) {
    const { upload } = opened;

    const finished = yield* bytesOf(upload).pipe(
      Effect.flatMap((had) =>
        had === upload.bytes ? Effect.as(finish(userId, opened), true) : Effect.succeed(false),
      ),
      alone(userId, upload.uploadId),
      Effect.catchTag("UploadDiffers", () => Effect.succeed(false)),
      // An upload looks empty in a folder that is not the server's.
      Effect.tap((done) => (done ? Effect.void : mount.check)),
      // One it cannot settle now waits for the next sweep.
      Effect.catch((error) =>
        Effect.logWarning("PhotoUploads.not_settled").pipe(
          Effect.annotateLogs({ reason: error.name }),
          Effect.as(true),
        ),
      ),
    );

    if (!finished) {
      yield* leased(call(serverFunctions.photosUploadDrop, { lease, uploadId: upload.uploadId }));
    }
  });

  const settleExpired = Effect.fn("PhotoUploads.settleExpired")(function* (lease: Lease) {
    const before = EpochMillis.make(yield* Clock.currentTimeMillis);

    const pageAt = (cursor: string | null) =>
      leased(call(serverFunctions.photosUploadsDue, { lease, before, cursor }));

    let page = yield* pageAt(null);

    for (;;) {
      const at = yield* Clock.currentTimeMillis;

      yield* Effect.forEach(
        page.uploads,
        ({ userId, upload }) => settleOne(lease, userId, { upload, match: null, at }),
        { discard: true },
      );

      if (page.isDone) return;

      page = yield* pageAt(page.continueCursor);
    }
  });

  return Service.of({ start, add, cancel, settleExpired });
});

/** Uploads into the vaults of `PHOTOS_DIR`. */
export const layer: Layer.Layer<
  Service,
  never,
  CoreSession.Service | PhotoStore.Service | PhotoMount.Service
> = Layer.effect(Service, make);
