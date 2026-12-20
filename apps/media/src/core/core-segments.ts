import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Effect, Semaphore } from "effect";
import type { FileSystem, Path } from "effect";

import type * as MediaConfig from "../media-config.ts";
import type * as MediaTools from "../media/media-tools.ts";
import type * as FileResolver from "../playback/file-resolver.ts";
import { resolveInsideRoots } from "../playback/file-resolver.ts";
import type * as StreamSessions from "../playback/stream-sessions.ts";
import type * as TranscodeCapabilities from "../playback/transcode-capabilities.ts";
import { extractFileSignals, finalizeSegments } from "../segments/analysis.ts";
import { onDisk } from "../trickplay/trickplay-job.ts";
import type * as TrickplayStore from "../trickplay/trickplay-store.ts";
import * as CoreJobs from "./core-jobs.ts";
import * as CoreSession from "./core-session.ts";

const CHANGED = "The file changed or left the library";

const retry = (error: { readonly message: string }) =>
  new CoreJobs.JobFailed({ message: error.message, retry: true });

/**
 * Read only the target from disk, extracting per-file audio, visual, and subtitle signals in
 * parallel across workers. Season-level matching and publication serialize per season so sibling
 * episodes see each other's fresh fingerprints without peer revision retries.
 */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;

  const context = yield* Effect.context<
    | MediaConfig.Service
    | FileResolver.Service
    | MediaTools.Service
    | TrickplayStore.Service
    | TranscodeCapabilities.Service
    | StreamSessions.Service
    | FileSystem.FileSystem
    | Path.Path
  >();

  const seasonLocks = new Map<string, Semaphore.Semaphore>();

  const withSeasonLock = <A, E, R>(
    seasonKey: string | undefined,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    if (seasonKey === undefined) return effect;

    let lock = seasonLocks.get(seasonKey);

    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      seasonLocks.set(seasonKey, lock);
    }

    return lock.withPermits(1)(effect);
  };

  return CoreJobs.handler({
    kind: "movies.segments",
    run: Effect.fn("CoreSegments.run")(function* ({ lease }, report) {
      const inputs = yield* session
        .call(serverFunctions.segmentInputs, { lease })
        .pipe(Effect.mapError(retry), Effect.flatMap(CoreJobs.held));

      if (inputs === null) return CHANGED;

      const { target } = inputs;

      const file = yield* resolveInsideRoots(target.fileId, { sidecars: true }).pipe(
        Effect.catchTags({
          MediaFileNotFound: () =>
            Effect.fail(new CoreJobs.JobFailed({ message: CHANGED, retry: false })),
          FileResolverUnavailable: (error) => Effect.fail(retry(error)),
        }),
      );

      const unchanged = onDisk(file.path).pipe(
        Effect.map(
          ({ sizeBytes, modifiedAt }) =>
            sizeBytes === target.sizeBytes && Math.trunc(modifiedAt) === target.modifiedAtMs,
        ),
      );

      if (!(yield* unchanged)) return CHANGED;

      yield* report({ done: 0, total: 1, message: "Detecting segments" });
      const signals = yield* extractFileSignals(file, target);

      if (!(yield* unchanged)) return CHANGED;

      const result = yield* withSeasonLock(
        target.seasonKey,
        Effect.gen(function* () {
          // Refresh peer revisions once this season's lock is held so concurrent sibling jobs do
          // not collide on stale peer revisions or miss newly cached peer fingerprints.
          const latest =
            target.seasonKey === undefined
              ? inputs
              : yield* session
                  .call(serverFunctions.segmentInputs, { lease })
                  .pipe(Effect.mapError(retry), Effect.flatMap(CoreJobs.held));

          if (latest === null) return "stale" as const;

          const matches = yield* finalizeSegments(file, latest.target, latest.peers, signals);

          return yield* session
            .call(serverFunctions.recordSegments, {
              lease,
              segments: matches.get(latest.target.fileId) ?? [],
              peers: latest.peers.map(({ fileId, revision }) => ({
                fileId,
                revision,
                segments: matches.get(fileId) ?? null,
              })),
            })
            .pipe(Effect.mapError(retry), Effect.flatMap(CoreJobs.held));
        }),
      );

      if (result === "stale") return CHANGED;

      if (result === "retry") {
        return yield* new CoreJobs.JobFailed({
          message: "Another episode changed during analysis",
          retry: true,
        });
      }

      yield* report({ done: 1, total: 1 });

      return "Segment analysis complete";
    }, Effect.provide(context)),
  });
});
