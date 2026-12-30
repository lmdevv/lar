import { v } from "convex/values";

import { internal } from "../_generated/api";
import { internalMutation } from "../_generated/server";
import { followDate } from "./write";

/**
 * Writes a photo's new date to a page of the favorites that copied its old one, and schedules the
 * next page. `takenAt` is the date it carries: it stops once the photo is gone or its date moved
 * on, since that change schedules a run of its own.
 */
export const follow = internalMutation({
  args: {
    photoId: v.id("photos"),
    takenAt: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, { photoId, takenAt, cursor }) => {
    const photo = await ctx.db.get(photoId);

    if (photo === null || photo.shelf === "purging" || photo.takenAt !== takenAt) return null;

    const next = await followDate(ctx.db, photo, cursor);

    if (next !== null) {
      await ctx.scheduler.runAfter(0, internal.photos.dates.follow, {
        photoId,
        takenAt,
        cursor: next,
      });
    }

    return null;
  },
});
