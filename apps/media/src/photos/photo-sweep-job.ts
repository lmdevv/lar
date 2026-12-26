/**
 * The `photos.sweep` job (ADR 0032): settles the uploads that expired, and deletes the files and
 * folders of `PHOTOS_DIR` that the core says nothing names any more. One that cannot be deleted
 * stays on the core's list for the next sweep.
 */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { Lease } from "@lar-media/contracts/server-functions";
import { Effect } from "effect";

import * as CoreJobs from "../core/core-jobs.ts";
import { JobFailed } from "../core/core-jobs.ts";
import * as CoreSession from "../core/core-session.ts";
import { leased } from "../core/scan-calls.ts";
import * as PhotoMount from "./photo-mount.ts";
import * as PhotoStore from "./photo-store.ts";
import * as PhotoUploads from "./photo-uploads.ts";

/** The handler of `photos.sweep`, for the server's `photos` pool. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const store = yield* PhotoStore.Service;
  const uploads = yield* PhotoUploads.Service;
  const mount = yield* PhotoMount.Service;

  const unusedPage = (lease: Lease, cursor: string | null) =>
    leased(session.call(serverFunctions.photosGarbage, { lease, cursor }));

  return CoreJobs.handler({
    kind: "photos.sweep",
    run: Effect.fn("PhotoSweepJob.run")(function* ({ lease }, report) {
      /** Stops the sweep in a folder that is not the server's, whose files say nothing of the core. */
      const inOurFolder = Effect.flatMap(mount.usable, (usable) =>
        usable
          ? Effect.void
          : new JobFailed({ message: new PhotoMount.WrongPhotosFolder().message, retry: false }),
      );

      yield* inOurFolder;
      yield* uploads.settleExpired(lease);

      let deleted = 0;
      let kept = 0;
      let cursor: string | null = null;

      for (;;) {
        const page: Effect.Success<ReturnType<typeof unusedPage>> = yield* unusedPage(
          lease,
          cursor,
        );

        yield* inOurFolder;

        const [removed, failed] = yield* Effect.partition(page.unused, ({ id, path }) =>
          store.removeUnused(path).pipe(
            Effect.tapError((error) => Effect.logWarning("PhotoSweepJob.not_deleted", error)),
            Effect.as(id),
          ),
        );

        if (removed.length > 0) {
          // Files of a disk that went away meanwhile look deleted, and stay on the core's list.
          yield* inOurFolder;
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
          message: `Deleted ${String(deleted)} unused files and folders; ${String(kept)} could not be deleted`,
          retry: false,
        });
      }

      return `Deleted ${String(deleted)} unused files and folders`;
    }),
  });
});
