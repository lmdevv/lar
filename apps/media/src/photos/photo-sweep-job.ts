/**
 * The `photos.sweep` job (ADR 0032): deletes the folders of `PHOTOS_DIR` that the core says no
 * photo names any more. One that cannot be deleted stays on the core's list for the next sweep.
 */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { Lease } from "@lar-media/contracts/server-functions";
import { Effect } from "effect";

import * as CoreJobs from "../core/core-jobs.ts";
import { JobFailed } from "../core/core-jobs.ts";
import * as CoreSession from "../core/core-session.ts";
import { leased } from "../core/scan-calls.ts";
import * as PhotoStore from "./photo-store.ts";

/** The handler of `photos.sweep`, for the server's `photos` pool. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const store = yield* PhotoStore.Service;

  const unusedPage = (lease: Lease, cursor: string | null) =>
    leased(session.call(serverFunctions.photosGarbage, { lease, cursor }));

  return CoreJobs.handler({
    kind: "photos.sweep",
    run: Effect.fn("PhotoSweepJob.run")(function* ({ lease }, report) {
      let deleted = 0;
      let kept = 0;
      let cursor: string | null = null;

      for (;;) {
        const page: Effect.Success<ReturnType<typeof unusedPage>> = yield* unusedPage(
          lease,
          cursor,
        );

        const [removed, failed] = yield* Effect.partition(page.unused, ({ id, path }) =>
          store.remove(path).pipe(
            Effect.tapError((error) => Effect.logWarning("PhotoSweepJob.not_deleted", error)),
            Effect.as(id),
          ),
        );

        if (removed.length > 0) {
          yield* leased(
            session.call(serverFunctions.photosGarbageRemoved, { lease, ids: removed }),
          );
        }

        deleted += removed.length;
        kept += failed.length;
        yield* report({ done: deleted, total: null });

        if (page.isDone) break;
        cursor = page.continueCursor;
      }

      if (kept > 0) {
        return yield* new JobFailed({
          message: `Deleted ${String(deleted)} unused folders; ${String(kept)} could not be deleted`,
          retry: false,
        });
      }

      return `Deleted ${String(deleted)} unused folders`;
    }),
  });
});
