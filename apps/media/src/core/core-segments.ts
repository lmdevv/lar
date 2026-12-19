import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Effect } from "effect";
import type { FileSystem, Path } from "effect";

import type * as MediaConfig from "../media-config.ts";
import type * as MediaTools from "../media/media-tools.ts";
import type * as FileResolver from "../playback/file-resolver.ts";
import { resolveInsideRoots } from "../playback/file-resolver.ts";
import { analyzeSegments } from "../segments/analysis.ts";
import { onDisk } from "../trickplay/trickplay-job.ts";
import type * as TrickplayStore from "../trickplay/trickplay-store.ts";
import * as CoreJobs from "./core-jobs.ts";
import * as CoreSession from "./core-session.ts";

const CHANGED = "The file changed or left the library";

const retry = (error: { readonly message: string }) =>
  new CoreJobs.JobFailed({ message: error.message, retry: true });

/** Read only the target from disk. Episode comparisons use cached windows for checked revisions. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;

  const context = yield* Effect.context<
    | MediaConfig.Service
    | FileResolver.Service
    | MediaTools.Service
    | TrickplayStore.Service
    | FileSystem.FileSystem
    | Path.Path
  >();

  return CoreJobs.handler({
    kind: "movies.segments",
    run: Effect.fn("CoreSegments.run")(function* ({ lease }, report) {
      const inputs = yield* session
        .call(serverFunctions.segmentInputs, { lease })
        .pipe(Effect.mapError(retry), Effect.flatMap(CoreJobs.held));

      if (inputs === null) return CHANGED;

      const { target, peers } = inputs;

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
      const matches = yield* analyzeSegments(file, target, peers);

      if (!(yield* unchanged)) return CHANGED;

      const result = yield* session
        .call(serverFunctions.recordSegments, {
          lease,
          segments: matches.get(target.fileId) ?? [],
          peers: peers.map(({ fileId, revision }) => ({
            fileId,
            revision,
            segments: matches.get(fileId) ?? null,
          })),
        })
        .pipe(Effect.mapError(retry), Effect.flatMap(CoreJobs.held));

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
