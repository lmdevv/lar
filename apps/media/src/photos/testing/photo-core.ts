/**
 * A stand-in for the core's photo functions, holding what the jobs tell it, and the services the
 * jobs' handlers run on: the real tools and a folder on disk.
 */
import { NodeServices } from "@effect/platform-node";
import { LibraryId, PhotoGarbageId, PhotoId } from "@lar-media/contracts/ids";
import type {
  KnownPhoto,
  PhotoReading,
  PhotoToRead,
  ScannedPhoto,
} from "@lar-media/contracts/models/photos";
import { Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import { TransportError } from "@lar-media/sdk/effect";
import { Context, Effect, Layer, Schema } from "effect";

import type * as CoreJobs from "../../core/core-jobs.ts";
import type * as CoreSession from "../../core/core-session.ts";
import * as MediaTools from "../../media/media-tools.ts";
import * as EncoderSlots from "../../playback/encoder-slots.ts";
import { makeFakeCore, reply } from "../../testing/fake-core.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import * as PhotoFiles from "../photo-files.ts";
import * as PhotoMount from "../photo-mount.ts";
import * as PhotoStore from "../photo-store.ts";
import * as PhotoUploads from "../photo-uploads.ts";

/** The lease of attempt `attempt` of the job the tests run. */
const leaseOf = (attempt = 1): Lease => Schema.decodeSync(Lease)({ jobId: "job1", attempt });

/** What the stand-in core knows, and what the jobs told it. */
export interface CoreState {
  /** The library's folders. */
  folders: ReadonlyArray<string>;
  known: ReadonlyArray<KnownPhoto>;
  toRead: ReadonlyArray<PhotoToRead>;
  gone: ReadonlyArray<string>;
  /** The versions of the job's photos that people may be looking at. */
  named: ReadonlyArray<{ readonly photoId: string; readonly versions: ReadonlyArray<string> }>;
  /** The mark of the photos folder the core keeps. */
  diskId: string | null;
  /** Whether the core cannot be reached when a photo is saved. */
  unreachable: boolean;
  video: PhotoToRead | null;
  /** What nothing names any more, a page each. */
  garbage: ReadonlyArray<ReadonlyArray<{ readonly id: string; readonly path: string }>>;
  /** Runs before the core names the photos to read, the video, a page of garbage, or the mark. */
  before: (asked: "photos" | "video" | "garbage" | "mark") => Effect.Effect<void>;
  /** What the core answers of a lease from the `leaseLasts`th save on. */
  leaseLasts: number;
  readonly upserted: Array<{
    readonly files: ReadonlyArray<ScannedPhoto>;
    readonly reread: boolean;
  }>;
  readonly missing: Array<ReadonlyArray<string>>;
  readonly readings: Array<{ readonly photoId: string; readonly reading: PhotoReading }>;
  readonly settled: Array<"made" | "failed" | "denied" | "left" | "no-room">;
  readonly removed: Array<string>;
  /** How often it was asked for the uploads that expired. */
  dueAsked: number;
  held: number;
}

/** A core that knows nothing yet. */
export const emptyCore = (): CoreState => ({
  folders: [],
  known: [],
  toRead: [],
  gone: [],
  named: [],
  diskId: null,
  unreachable: false,
  video: null,
  garbage: [],
  before: () => Effect.void,
  leaseLasts: Number.POSITIVE_INFINITY,
  upserted: [],
  missing: [],
  readings: [],
  settled: [],
  removed: [],
  dueAsked: 0,
  held: 0,
});

const held = <Value>(value: Value) => ({ outcome: "held" as const, value });

const answering = <Value>(value: () => Value) => Effect.sync(() => held(value()));

/** The core session over `state`. */
const coreOver = (state: CoreState) => {
  const before = (asked: Parameters<CoreState["before"]>[0]) =>
    Effect.suspend(() => state.before(asked));

  return makeFakeCore([
    reply(serverFunctions.scanTarget, () =>
      answering(() => ({ libraryId: LibraryId.make("library1"), folders: state.folders })),
    ),
    reply(serverFunctions.claimFolders, () => answering(() => ({ claimed: true as const }))),
    reply(serverFunctions.photosKnown, ({ from, to }) =>
      answering(() => ({
        files: state.known.filter(
          ({ path }) => (from === undefined || path >= from) && (to === undefined || path < to),
        ),
        continueCursor: "",
        isDone: true,
      })),
    ),
    reply(serverFunctions.photosUpsert, ({ files, reread }) =>
      answering(() => {
        state.upserted.push({ files, reread });

        return { added: files.length, reading: files.length };
      }),
    ),
    reply(serverFunctions.photosMissing, ({ paths }) =>
      answering(() => {
        state.missing.push(paths);

        return { marked: paths.length };
      }),
    ),
    reply(serverFunctions.photosToRead, () =>
      Effect.andThen(
        before("photos"),
        answering(() => ({
          photos: state.toRead,
          gone: state.gone.map((id) => PhotoId.make(id)),
          named: [
            ...state.toRead.flatMap(({ photoId }) =>
              state.named.some((one) => one.photoId === photoId) ? [] : [{ photoId, versions: [] }],
            ),
            ...state.named.map(({ photoId, versions }) => ({
              photoId: PhotoId.make(photoId),
              versions,
            })),
          ],
        })),
      ),
    ),
    reply(serverFunctions.photosCommit, ({ photoId, reading }) =>
      Effect.gen(function* () {
        if (state.unreachable) {
          return yield* new TransportError({
            operation: "photosCommit",
            message: "Unreachable",
            cause: null,
          });
        }

        if (state.readings.length >= state.leaseLasts) return { outcome: "lost" as const };

        state.readings.push({ photoId, reading });

        return held({ taken: true });
      }),
    ),
    reply(serverFunctions.photosHold, () =>
      answering(() => {
        state.held += 1;

        return null;
      }),
    ),
    reply(serverFunctions.photosVideoTarget, () =>
      Effect.andThen(
        before("video"),
        answering(() => state.video),
      ),
    ),
    reply(serverFunctions.photosVideoSettle, ({ copy }) =>
      answering(() => {
        state.settled.push(copy);

        return null;
      }),
    ),
    reply(serverFunctions.photosDisk, () => Effect.map(before("mark"), () => state.diskId)),
    reply(serverFunctions.photosDiskKeep, ({ diskId }) =>
      Effect.sync(() => (state.diskId ??= diskId)),
    ),
    reply(serverFunctions.photosUploadsDue, () =>
      answering(() => {
        state.dueAsked += 1;

        return { uploads: [], continueCursor: "", isDone: true };
      }),
    ),
    reply(serverFunctions.photosGarbage, ({ cursor }) => {
      const page = Number(cursor ?? "0");

      return Effect.andThen(
        before("garbage"),
        answering(() => ({
          unused: (state.garbage[page] ?? []).map(({ id, path }) => ({
            id: PhotoGarbageId.make(id),
            path,
          })),
          continueCursor: String(page + 1),
          isDone: page + 1 >= state.garbage.length,
        })),
      );
    }),
    reply(serverFunctions.photosGarbageRemoved, ({ ids }) =>
      answering(() => {
        state.removed.push(...ids);

        return null;
      }),
    ),
  ]);
};

/** What the jobs' handlers run on: the tools of this machine, and `settings` for the folders. */
const photoServices = (settings: Readonly<Record<string, string>>) =>
  Layer.mergeAll(PhotoFiles.layer, PhotoStore.layer, EncoderSlots.transcodesLayer).pipe(
    Layer.provideMerge(MediaTools.layer),
    Layer.provideMerge(
      testConfigLayer({
        FFMPEG_PATH: process.env["FFMPEG_PATH"] ?? "ffmpeg",
        FFPROBE_PATH: process.env["FFPROBE_PATH"] ?? "ffprobe",
        ...settings,
      }),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

/** The services of a server with `settings`, until the test ends. */
export const servicesWith = (settings: Readonly<Record<string, string>>) =>
  Layer.build(photoServices(settings));

type ServiceIds = Layer.Success<ReturnType<typeof photoServices>>;

/** Runs a job with `payload` over the stand-in core `state`, on `services`. */
export const runJob = Effect.fnUntraced(function* (
  setup: Effect.Effect<
    CoreJobs.AnyHandler,
    never,
    ServiceIds | CoreSession.Service | PhotoMount.Service | PhotoUploads.Service
  >,
  payload: Parameters<CoreJobs.AnyHandler["run"]>[0]["payload"],
  state: CoreState,
  services: Context.Context<ServiceIds>,
  attempt?: number,
) {
  const core = yield* coreOver(state);

  const session = yield* Layer.build(
    PhotoUploads.layer.pipe(
      Layer.provideMerge(PhotoMount.layer),
      Layer.provideMerge(core.layer),
      Layer.provide(Layer.succeedContext(services)),
    ),
  );

  const job = yield* setup.pipe(Effect.provideContext(Context.merge(services, session)));

  return yield* job.run({ lease: leaseOf(attempt), payload }, () => Effect.void);
});
