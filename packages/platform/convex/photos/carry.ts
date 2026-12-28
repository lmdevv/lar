import { v } from "convex/values";

import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";
import { shownBy } from "./live";
import { carryOver } from "./write";

/** Favorites, and album entries, of a clip that one call hands to its photo. */
const CARRIED_BATCH = 100;

/**
 * Hands what is left of a clip's favorites and album entries to its photo, a batch at a time, after the
 * few that went as they were joined. It stops once the clip is an ordinary video again, which keeps
 * the rest.
 */
export const rest = internalMutation({
  args: { clipId: v.id("photos") },
  returns: v.null(),
  handler: async (ctx, { clipId }) => {
    const clip = await ctx.db.get(clipId);

    if (clip?.shelf !== "clip") return null;

    if (await carryOver(ctx.db, clipId, await shownBy(ctx.db, clip), CARRIED_BATCH)) {
      await ctx.scheduler.runAfter(0, internal.photos.carry.rest, { clipId });
    }

    return null;
  },
});
