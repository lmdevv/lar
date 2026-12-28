import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { inOrder } from "../core/lib/inOrder";
import { deleteGrantsBatch } from "../core/permissions/grants";
import { NO_COST, meterFrom } from "./budget";
import { musicStore } from "./write";

const PURGE_BATCH = 100;

type CleanupDb = Pick<MutationCtx, "db">;

/** Bounded cleanup batch result shared across account deletion stages. */
export interface CleanupStepResult {
  readonly cleaned: number;
  readonly done: boolean;
}

/**
 * Deletes one bounded batch of a private music playlist's items, removing the playlist row itself
 * once its items are drained. Retry-safe when resumed from the same playlist id.
 */
export const purgeOwnedPlaylistStep = async (
  ctx: CleanupDb,
  playlistId: Id<"playlists">,
): Promise<CleanupStepResult> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));

  const items = await store.take(
    "playlistItems",
    (q) => q.withIndex("by_playlist_position", (index) => index.eq("playlistId", playlistId)),
    PURGE_BATCH,
  );

  await Promise.all(items.map((item) => store.deletePlaylistItem(item._id)));

  if (items.length === PURGE_BATCH) return { cleaned: items.length, done: false };

  const playlist = await store.get("playlists", playlistId);

  if (playlist !== null) await store.deletePlaylist(playlist._id);

  return { cleaned: items.length + (playlist === null ? 0 : 1), done: true };
};

/** Transfers ownership of a shared music playlist to an active successor. */
export const transferOwnedPlaylist = async (
  ctx: CleanupDb,
  playlistId: Id<"playlists">,
  nextOwnerId: Id<"users">,
): Promise<boolean> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));
  const playlist = await store.get("playlists", playlistId);

  if (playlist === null || playlist.ownerId === nextOwnerId) return false;

  await store.transferPlaylistOwner(playlist._id, nextOwnerId);

  return true;
};

/**
 * Deletes one bounded batch of a private or preview radio station's favorites and recents,
 * removing the station row itself once its child rows are drained.
 */
export const purgeOwnedStationStep = async (
  ctx: CleanupDb,
  stationId: Id<"radioStations">,
): Promise<CleanupStepResult> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));
  const half = Math.floor(PURGE_BATCH / 2);

  const [favorites, recent] = await Promise.all([
    store.take(
      "radioFavorites",
      (q) => q.withIndex("by_station_user", (index) => index.eq("stationId", stationId)),
      half,
    ),
    store.take(
      "radioRecentStations",
      (q) => q.withIndex("by_station_user", (index) => index.eq("stationId", stationId)),
      half,
    ),
  ]);

  await Promise.all([
    ...favorites.map((row) => store.deleteFavorite(row._id)),
    ...recent.map((row) => store.deleteRecentStation(row._id)),
  ]);

  const drained = favorites.length + recent.length;

  if (favorites.length === half || recent.length === half) {
    return { cleaned: drained, done: false };
  }

  const station = await store.get("radioStations", stationId);

  if (station !== null) await store.deleteStation(station._id);

  return { cleaned: drained + (station === null ? 0 : 1), done: true };
};

/** Transfers ownership of a shared radio station to an active successor. */
export const transferOwnedStation = async (
  ctx: CleanupDb,
  stationId: Id<"radioStations">,
  nextOwnerId: Id<"users">,
): Promise<boolean> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));
  const station = await store.get("radioStations", stationId);

  if (station === null || station.ownerId === nextOwnerId) return false;

  await store.transferStationOwner(station._id, nextOwnerId);

  return true;
};

/**
 * Purges up to `PURGE_BATCH` of a deleted user's private music data through `musicStore`.
 * Deletes `plays` before `trackPlays`, `albumPlays`, and `artistPlays` so the listening catch-up
 * cron cannot recreate stats rows for deleted plays.
 */
export const purgeUserMusicBatch = async (
  ctx: CleanupDb,
  userId: Id<"users">,
): Promise<CleanupStepResult> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));

  const orphanedPlaylist = await store.first("playlists", (q) =>
    q.withIndex("by_owner_updated", (index) => index.eq("ownerId", userId)),
  );

  if (orphanedPlaylist !== null) {
    const grants = await deleteGrantsBatch(
      ctx.db,
      { type: "playlist", id: orphanedPlaylist._id },
      PURGE_BATCH,
    );

    if (!grants.done) return { cleaned: grants.cleaned, done: false };

    const items = await purgeOwnedPlaylistStep(ctx, orphanedPlaylist._id);

    return { cleaned: grants.cleaned + items.cleaned, done: false };
  }

  const orphanedStation = await store.first("radioStations", (q) =>
    q.withIndex("by_owner_preview", (index) => index.eq("ownerId", userId)),
  );

  if (orphanedStation !== null) {
    const grants = await deleteGrantsBatch(
      ctx.db,
      { type: "radioStation", id: orphanedStation._id },
      PURGE_BATCH,
    );

    if (!grants.done) return { cleaned: grants.cleaned, done: false };

    const child = await purgeOwnedStationStep(ctx, orphanedStation._id);

    return { cleaned: grants.cleaned + child.cleaned, done: false };
  }

  // Ordered strictly so `plays` drains completely before listening stats (`trackPlays`,
  // `albumPlays`, `artistPlays`).
  const batches: ReadonlyArray<(limit: number) => Promise<number>> = [
    async (limit) => {
      const rows = await store.take(
        "radioFavorites",
        (q) => q.withIndex("by_user", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteFavorite(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "radioRecentStations",
        (q) => q.withIndex("by_user_played", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteRecentStation(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "musicSleepTimers",
        (q) => q.withIndex("by_user", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteTimer(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "playQueues",
        (q) => q.withIndex("by_user", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteQueue(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "playQueueEntries",
        (q) => q.withIndex("by_queue_order", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteQueueEntry(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "likes",
        (q) => q.withIndex("by_user_liked", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteLike(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "trackStars",
        (q) => q.withIndex("by_user_track", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteStars(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "plays",
        (q) => q.withIndex("by_user_played", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deletePlay(row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "trackPlays",
        (q) => q.withIndex("by_user_track", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteListening("trackPlays", row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "albumPlays",
        (q) => q.withIndex("by_user_album", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteListening("albumPlays", row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "artistPlays",
        (q) => q.withIndex("by_user_artist", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteListening("artistPlays", row._id)));

      return rows.length;
    },
    async (limit) => {
      const rows = await store.take(
        "listens",
        (q) => q.withIndex("by_user_started", (index) => index.eq("userId", userId)),
        limit,
      );

      await Promise.all(rows.map((row) => store.deleteListen(row._id)));

      return rows.length;
    },
  ];

  const state = { cleaned: 0, remaining: PURGE_BATCH, done: true };

  await inOrder(batches, async (run) => {
    if (state.remaining <= 0) return;

    const removed = await run(state.remaining);

    state.cleaned += removed;
    state.remaining -= removed;

    if (state.remaining === 0) state.done = false;
  });

  return { cleaned: state.cleaned, done: state.done };
};
