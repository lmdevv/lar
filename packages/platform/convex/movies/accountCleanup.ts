import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { inOrder } from "../core/lib/inOrder";

const PURGE_BATCH = 100;

/** Bounded cleanup batch result shared across account deletion stages. */
export interface CleanupStepResult {
  readonly cleaned: number;
  readonly done: boolean;
}

/**
 * Deletes one bounded batch of a private video playlist's items, removing the playlist row itself
 * once its items are drained. Retry-safe when resumed from the same playlist id.
 */
export const purgeOwnedVideoPlaylistStep = async (
  ctx: Pick<MutationCtx, "db">,
  playlistId: Id<"videoPlaylists">,
): Promise<CleanupStepResult> => {
  const items = await ctx.db
    .query("videoPlaylistItems")
    .withIndex("by_playlist_position", (q) => q.eq("playlistId", playlistId))
    .take(PURGE_BATCH);

  await Promise.all(items.map((item) => ctx.db.delete(item._id)));

  if (items.length === PURGE_BATCH) return { cleaned: items.length, done: false };

  const playlist = await ctx.db.get(playlistId);

  if (playlist !== null) await ctx.db.delete(playlist._id);

  return { cleaned: items.length + (playlist === null ? 0 : 1), done: true };
};

/** Purges up to `PURGE_BATCH` of a deleted user's private movies watch history and list rows. */
export const purgeUserMoviesBatch = async (
  ctx: Pick<MutationCtx, "db">,
  userId: Id<"users">,
): Promise<CleanupStepResult> => {
  const steps: ReadonlyArray<
    (limit: number) => Promise<
      ReadonlyArray<{
        readonly _id: Id<
          "watchProgress" | "moviePlaybackStarts" | "viewings" | "myList" | "watchMarks"
        >;
      }>
    >
  > = [
    (limit) =>
      ctx.db
        .query("watchProgress")
        .withIndex("by_user_played", (q) => q.eq("userId", userId))
        .take(limit),
    (limit) =>
      ctx.db
        .query("moviePlaybackStarts")
        .withIndex("by_user_playback", (q) => q.eq("userId", userId))
        .take(limit),
    (limit) =>
      ctx.db
        .query("viewings")
        .withIndex("by_user_started", (q) => q.eq("userId", userId))
        .take(limit),
    (limit) =>
      ctx.db
        .query("myList")
        .withIndex("by_user_added", (q) => q.eq("userId", userId))
        .take(limit),
    (limit) =>
      ctx.db
        .query("watchMarks")
        .withIndex("by_user_title", (q) => q.eq("userId", userId))
        .take(limit),
  ];

  const state = { cleaned: 0, remaining: PURGE_BATCH, done: true };

  await inOrder(steps, async (takeRows) => {
    if (state.remaining <= 0) return;

    const rows = await takeRows(state.remaining);

    if (rows.length === 0) return;

    await Promise.all(rows.map((row) => ctx.db.delete(row._id)));
    state.cleaned += rows.length;
    state.remaining -= rows.length;

    if (state.remaining === 0) state.done = false;
  });

  return { cleaned: state.cleaned, done: state.done };
};
