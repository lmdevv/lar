import type { Platform } from "@lar-media/sdk/effect";
import { Effect, Option, Schema } from "effect";

import { eventually, runHost } from "../testing/core-stack.ts";

const ScanEnd = Schema.Struct({ status: Schema.String, message: Schema.NullOr(Schema.String) });

export type ScanEnd = typeof ScanEnd.Type;

/**
 * Asks for a scan of `libraryId` as `platform` and waits for it to end. A scan already queued or
 * running is joined whatever its mode, so this asks again until its own scan ran: the server's
 * startup rescan can leave one queued behind the first scan.
 */
export const scanNow = async (
  platform: Platform.Interface,
  libraryId: Platform.Id<"libraries">,
  mode?: "incremental" | "full",
): Promise<ScanEnd> => {
  const queued = await Effect.runPromise(
    platform.core.libraries.scan(mode === undefined ? { libraryId } : { libraryId, mode }),
  );

  const job = await eventually(
    "the scan to end",
    async () => {
      const found = await runHost("core/jobs/admin:get", { jobId: queued.jobId }, ScanEnd);

      return found.status === "succeeded" || found.status === "failed"
        ? Option.some(found)
        : Option.none();
    },
    120_000,
  );

  return queued.created ? job : scanNow(platform, libraryId, mode);
};
