import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";

const PURGE_BATCH = 100;

const PLAYLIST_ITEMS_BATCH = 200;

/** Deletes one bounded page of entries belonging to a removed private video playlist. */
export const purgeVideoPlaylistItems = internalMutation({
  args: { playlistId: v.id("videoPlaylists") },
  returns: v.null(),
  handler: async (ctx, { playlistId }) => {
    const items = await ctx.db
      .query("videoPlaylistItems")
      .withIndex("by_playlist_position", (q) => q.eq("playlistId", playlistId))
      .take(PLAYLIST_ITEMS_BATCH);

    await Promise.all(items.map((item) => ctx.db.delete(item._id)));

    if (items.length === PLAYLIST_ITEMS_BATCH) {
      await ctx.scheduler.runAfter(0, internal.movies.accountCleanup.purgeVideoPlaylistItems, {
        playlistId,
      });
    }

    return null;
  },
});

/** Deletes a private video playlist and schedules bounded removal of its entries. */
export const removeOwnedVideoPlaylist = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  playlistId: Id<"videoPlaylists">,
): Promise<boolean> => {
  const playlist = await ctx.db.get(playlistId);

  if (playlist === null) return false;

  await ctx.db.delete(playlist._id);
  await ctx.scheduler.runAfter(0, internal.movies.accountCleanup.purgeVideoPlaylistItems, {
    playlistId: playlist._id,
  });

  return true;
};

/** Purges one bounded batch of a deleted user's private movies watch history and list rows. */
export const purgeUserMoviesBatch = async (
  ctx: Pick<MutationCtx, "db">,
  userId: Id<"users">,
): Promise<{ readonly deleted: number; readonly done: boolean }> => {
  const progress = await ctx.db
    .query("watchProgress")
    .withIndex("by_user_played", (q) => q.eq("userId", userId))
    .take(PURGE_BATCH);

  if (progress.length > 0) {
    await Promise.all(progress.map((row) => ctx.db.delete(row._id)));

    return { deleted: progress.length, done: false };
  }

  const starts = await ctx.db
    .query("moviePlaybackStarts")
    .withIndex("by_user_playback", (q) => q.eq("userId", userId))
    .take(PURGE_BATCH);

  if (starts.length > 0) {
    await Promise.all(starts.map((row) => ctx.db.delete(row._id)));

    return { deleted: starts.length, done: false };
  }

  const viewings = await ctx.db
    .query("viewings")
    .withIndex("by_user_started", (q) => q.eq("userId", userId))
    .take(PURGE_BATCH);

  if (viewings.length > 0) {
    await Promise.all(viewings.map((row) => ctx.db.delete(row._id)));

    return { deleted: viewings.length, done: false };
  }

  const listEntries = await ctx.db
    .query("myList")
    .withIndex("by_user_added", (q) => q.eq("userId", userId))
    .take(PURGE_BATCH);

  if (listEntries.length > 0) {
    await Promise.all(listEntries.map((row) => ctx.db.delete(row._id)));

    return { deleted: listEntries.length, done: false };
  }

  const marks = await ctx.db
    .query("watchMarks")
    .withIndex("by_user_title", (q) => q.eq("userId", userId))
    .take(PURGE_BATCH);

  if (marks.length > 0) {
    await Promise.all(marks.map((row) => ctx.db.delete(row._id)));

    return { deleted: marks.length, done: false };
  }

  return { deleted: 0, done: true };
};
