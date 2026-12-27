/**
 * The `photos.video` job (ADR 0032): makes `play.mp4`, the copy of a video that browsers play, in
 * the folder of the version it is for. Encoding takes one of the server's encoders, once no one who
 * watches something needs it (ADR 0014), and starts over after giving it back.
 *
 * It names videos by their ID only, as `photos.ingest` does.
 */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { Lease } from "@lar-media/contracts/server-functions";
import type { PhotoToRead } from "@lar-media/contracts/models/photos";
import { Data, Effect, FileSystem, Match, Option, Result, type Scope } from "effect";

import * as CoreJobs from "../core/core-jobs.ts";
import { Settled } from "../core/core-jobs.ts";
import * as CoreSession from "../core/core-session.ts";
import { leased } from "../core/scan-calls.ts";
import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as EncoderSlots from "../playback/encoder-slots.ts";
import * as PhotoFiles from "./photo-files.ts";
import * as PhotoMount from "./photo-mount.ts";
import * as PhotoStore from "./photo-store.ts";
import {
  holdBack,
  type OpenedPhoto,
  openOriginal,
  NoOriginal,
  outcomeOf,
  readOriginals,
} from "./photo-work.ts";
import {
  bytesFor,
  copyArgs,
  decodeDescription,
  describeArgs,
  planCopy,
  timeFor,
} from "./video-copy.ts";

/** Memory ffmpeg may allocate: 4 GiB, which decoding 4K HEVC on several threads fits in. */
const MEMORY_KIB = 4 * 1024 * 1024;

/** No copy came of the video. */
class NoCopy extends Data.TaggedError("NoCopy")<{
  /**
   * What the job comes to. Only `failed` uses up a try: `held` puts the job back, as the server could
   * copy no video at all, and the core settles the others (`photosVideoSettle`).
   */
  readonly outcome: "failed" | "denied" | "left" | "no-room" | "held";
  /** For the log, without the video's path. */
  readonly reason: string;
}> {}

const failed = (reason: string) => () => new NoCopy({ outcome: "failed", reason });

const held = (reason: string) => () => new NoCopy({ outcome: "held", reason });

/** The original is not as the core has it, or closed to Lar: the next scan of its library looks. */
const closed = (photo: PhotoToRead, error: NoOriginal) =>
  new NoCopy({ outcome: outcomeOf(photo, error), reason: error.reason });

const toolFailure = (error: MediaTools.MediaToolFailed) =>
  (PhotoFiles.isServerFault(error) ? held : failed)(
    `${error.tool}-${String(error.exitCode ?? error.signal)}`,
  )();

const storeFailure = Match.type<PhotoStore.StoreError>().pipe(
  Match.tag("NotAPhotoFolder", failed("not-a-folder")),
  Match.tag("PhotoStoreFailed", held("not-written")),
  Match.exhaustive,
);

/** The handler of `photos.video`, for the server's `photos.background` pool. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const config = yield* MediaConfig.Service;
  const files = yield* PhotoFiles.Service;
  const store = yield* PhotoStore.Service;
  const mount = yield* PhotoMount.Service;
  const tools = yield* MediaTools.Service;
  const encoders = yield* EncoderSlots.Transcodes;
  const fs = yield* FileSystem.FileSystem;

  /** Runs `encode` while it holds one of the server's encoders, from the start each time. */
  const withEncoder = <A, E>(encode: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.scoped(
      Effect.gen(function* () {
        const slot = yield* encoders.background(yield* Effect.scope);
        yield* slot.ready;

        return yield* Effect.raceFirst(
          Effect.asSome(encode),
          slot.displaced.pipe(Effect.andThen(Effect.succeedNone)),
        );
      }),
    ).pipe(
      Effect.flatMap((made) =>
        Option.isSome(made)
          ? Effect.succeed(made.value)
          : Effect.logInfo("PhotoVideoJob.displaced").pipe(
              Effect.andThen(Effect.suspend(() => withEncoder(encode))),
            ),
      ),
    );

  /** What reads the video, and how it is copied. */
  const plan = Effect.fnUntraced(function* (video: OpenedPhoto) {
    const [read] = yield* readOriginals(files, [video]).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.mapError(held("work-failed")),
    );

    if (read === undefined || Result.isFailure(read) || read.success.format.type !== "video") {
      return yield* failed("not-a-video")();
    }

    const { demuxer } = read.success.format;

    const described = yield* tools
      .photoTool("ffprobe", describeArgs(video.original.path, demuxer), {
        timeout: config.probeTimeout,
        memoryKib: MEMORY_KIB,
      })
      .pipe(
        Effect.mapError(toolFailure),
        Effect.flatMap(({ stdout }) =>
          decodeDescription(stdout).pipe(Effect.mapError(failed("not-described"))),
        ),
      );

    const copy = planCopy(described);

    return copy === undefined ? yield* failed("no-picture")() : { copy, demuxer };
  });

  /** Makes the copy of `photo` for `version`, in place once it is whole. */
  const make = Effect.fnUntraced(function* (photo: PhotoToRead, version: string, lease: Lease) {
    if (yield* store.dropCopies(photo.photoId, version).pipe(Effect.mapError(storeFailure))) {
      return yield* failed("server-died")();
    }

    const original = yield* openOriginal(photo, store, config).pipe(
      Effect.mapError((error) => closed(photo, error)),
    );

    /** `work` on the original, unless the original changed or went away meanwhile. */
    const reading = <A>(work: Effect.Effect<A, NoCopy>): Effect.Effect<A, NoCopy> =>
      Effect.result(work).pipe(
        Effect.flatMap((read) =>
          Effect.flatMap(original.unchanged, (unchanged) =>
            unchanged
              ? Effect.fromResult(read)
              : Effect.fail(closed(photo, new NoOriginal({ reason: "moved" }))),
          ),
        ),
      );

    /** Runs `use` on the file of an unfinished copy, whose presence says that the server died. */
    const copying = <A>(
      use: (file: PhotoStore.UnfinishedCopy) => Effect.Effect<A, NoCopy, Scope.Scope>,
    ) =>
      Effect.scoped(
        store
          .newCopy(photo.photoId, version, lease)
          .pipe(Effect.mapError(storeFailure), Effect.flatMap(use)),
      );

    const { copy, demuxer } = yield* reading(copying(() => plan({ photo, original })));

    if (!(yield* store.hasRoom(bytesFor(copy, photo.bytes)))) {
      return yield* new NoCopy({ outcome: "no-room", reason: "no-room" });
    }

    const write = copying((file) =>
      reading(
        tools
          .photoTool("ffmpeg", copyArgs(copy, original.path, demuxer, file.path), {
            timeout: timeFor(copy),
            memoryKib: MEMORY_KIB,
          })
          .pipe(Effect.mapError(toolFailure)),
      ).pipe(Effect.andThen(file.keep.pipe(Effect.mapError(storeFailure)))),
    );

    return yield* copy.encodes ? withEncoder(write) : write;
  });

  return CoreJobs.handler({
    kind: "photos.video",
    run: Effect.fn("PhotoVideoJob.run")(function* ({ lease, payload }) {
      if (!(yield* mount.usable)) return yield* holdBack(session, lease);

      const video = yield* leased(session.call(serverFunctions.photosVideoTarget, { lease }));

      if (video === null) return "The video changed or was deleted";

      if (!(yield* store.hasRoom())) return yield* holdBack(session, lease);

      const copy = yield* Effect.scoped(make(video, payload.version, lease)).pipe(
        Effect.catchDefect(failed("internal-error")),
        Effect.as("made" as const),
        Effect.catch(({ outcome, reason }) =>
          Effect.logWarning("PhotoVideoJob.not_copied").pipe(
            Effect.annotateLogs({ photoId: video.photoId, reason }),
            Effect.as(outcome),
          ),
        ),
      );

      if (copy === "held") return yield* holdBack(session, lease);

      // The disk may have gone while the copy was made.
      if (!(yield* mount.usable)) return yield* holdBack(session, lease);

      yield* leased(session.call(serverFunctions.photosVideoSettle, { lease, copy }));

      return new Settled({ outcome: copy });
    }),
  });
});
