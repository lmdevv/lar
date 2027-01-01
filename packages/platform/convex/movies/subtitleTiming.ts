import { isValidTimingMap } from "@lar-media/contracts/timing";
import { getDocumentSize, v } from "convex/values";

import { callerOfSession } from "../core/auth/caller";
import { leaseAnswer, withJobLease } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import { fail } from "../core/lib/errors";
import { serverMutation } from "../core/lib/serverFacing";
import { DOCUMENT_BYTES } from "./fit";
import { queueTiming, subtitleFile, subtitleFileIds, timingOf, withTiming } from "./subtitleState";
import { contentRevision } from "./trickplayState";
import { subtitleTiming } from "./validators";
import { patchMediaFile } from "./write";

/** An editor's request: check a subtitle's timing, or show it with the one or the other. */
export const change = serverMutation({
  args: {
    sessionId: v.id("authSessions"),
    fileId: v.id("mediaFiles"),
    trackId: v.string(),
    to: v.union(v.literal("check"), v.literal("synced"), v.literal("original")),
  },
  returns: v.null(),
  handler: async (ctx, { sessionId, fileId, trackId, to }) => {
    const caller = await callerOfSession(ctx.db, sessionId, "movies:edit");
    const { file } = await subtitleFile(ctx.db, caller, fileId, true);

    if (!subtitleFileIds(file).includes(trackId)) return fail("not_found", "No such subtitle");

    const timing = timingOf(file, trackId);

    if (to !== "check" && timing?.outcome !== "moved")
      return fail("conflict", "This subtitle has no synced timing. Sync it first.");

    const original = to === "original";

    if (timing !== undefined && timing.original !== original) {
      await patchMediaFile(ctx.db, file, {
        subtitleTimings: withTiming(file, { ...timing, original }),
      });
    }

    if (to === "check") await queueTiming(ctx, file, trackId);

    return null;
  },
});

/** Keeps what a check found, unless the video or the subtitle went or changed meanwhile. */
export const record = serverMutation({
  args: {
    lease,
    result: v.object({
      source: subtitleTiming.fields.source,
      outcome: subtitleTiming.fields.outcome,
      evidence: subtitleTiming.fields.evidence,
      map: subtitleTiming.fields.map,
    }),
  },
  returns: leaseAnswer(v.union(v.literal("saved"), v.literal("stale"))),
  handler: (ctx, { lease: held, result }) =>
    withJobLease(ctx, ["movies.subtitles"], held, async ({ payload }) => {
      const { fileId, trackId, revision } = payload;
      const file = await ctx.db.get(fileId);

      if (
        file === null ||
        file.missing ||
        contentRevision(file) !== revision ||
        !subtitleFileIds(file).includes(trackId)
      )
        return { outcome: "held", value: "stale" as const };

      if (!isValidTimingMap(result.map)) return fail("invalid_args", "Invalid subtitle timing map");

      const before = timingOf(file, trackId);

      const subtitleTimings = withTiming(file, {
        ...result,
        trackId,
        revision,
        original: before?.original ?? false,
      });

      // A timing must never evict a track, chapter, or sidecar to fit the document.
      if (getDocumentSize({ ...file, subtitleTimings }) > DOCUMENT_BYTES.mediaFiles)
        return fail("conflict", "This file has no room for another subtitle timing.");

      await patchMediaFile(ctx.db, file, { subtitleTimings });

      return { outcome: "held", value: "saved" as const };
    }),
});
