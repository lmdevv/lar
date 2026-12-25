import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { deleteGrantsOn } from "../core/permissions/grants";
import { NO_COST, meterFrom } from "./budget";
import { musicStore } from "./write";

const PURGE_BATCH = 100;

type CleanupCtx = Pick<MutationCtx, "db" | "scheduler">;

/** Deletes a private music playlist and schedules purging its entries. */
export const removeOwnedPlaylist = async (
  ctx: CleanupCtx,
  playlistId: Id<"playlists">,
): Promise<boolean> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));
  const playlist = await store.get("playlists", playlistId);

  if (playlist === null) return false;

  await store.deletePlaylist(playlist._id);
  await ctx.scheduler.runAfter(0, internal.music.playlists.purgeItems, {
    playlistId: playlist._id,
    cursor: null,
  });

  return true;
};

/** Transfers ownership of a shared music playlist to an active successor. */
export const transferOwnedPlaylist = async (
  ctx: Pick<MutationCtx, "db">,
  playlistId: Id<"playlists">,
  nextOwnerId: Id<"users">,
): Promise<boolean> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));
  const playlist = await store.get("playlists", playlistId);

  if (playlist === null || playlist.ownerId === nextOwnerId) return false;

  await store.transferPlaylistOwner(playlist._id, nextOwnerId);

  return true;
};

/** Deletes a private or preview radio station and schedules purging its favorites and recents. */
export const removeOwnedStation = async (
  ctx: CleanupCtx,
  stationId: Id<"radioStations">,
): Promise<boolean> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));
  const station = await store.get("radioStations", stationId);

  if (station === null) return false;

  await store.deleteStation(station._id);
  await ctx.scheduler.runAfter(0, internal.music.radio.purge, { stationId: station._id });

  return true;
};

/** Transfers ownership of a shared radio station to an active successor. */
export const transferOwnedStation = async (
  ctx: Pick<MutationCtx, "db">,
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
 * Purges one bounded batch of a deleted user's private music data through `musicStore`.
 * Deletes `plays` before `trackPlays`, `albumPlays`, and `artistPlays` so the listening catch-up
 * cron cannot recreate stats rows for deleted plays.
 */
export const purgeUserMusicBatch = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
): Promise<{ readonly deleted: number; readonly done: boolean }> => {
  const store = musicStore(ctx.db, meterFrom(NO_COST));

  const orphanedPlaylists = await store.take(
    "playlists",
    (q) => q.withIndex("by_owner_updated", (index) => index.eq("ownerId", userId)),
    PURGE_BATCH,
  );

  if (orphanedPlaylists.length > 0) {
    await Promise.all(
      orphanedPlaylists.map(async (playlist) => {
        await deleteGrantsOn(ctx, { type: "playlist", id: playlist._id });
        await store.deletePlaylist(playlist._id);
        await ctx.scheduler.runAfter(0, internal.music.playlists.purgeItems, {
          playlistId: playlist._id,
          cursor: null,
        });
      }),
    );

    return { deleted: orphanedPlaylists.length, done: false };
  }

  const orphanedStations = await store.take(
    "radioStations",
    (q) => q.withIndex("by_owner_preview", (index) => index.eq("ownerId", userId)),
    PURGE_BATCH,
  );

  if (orphanedStations.length > 0) {
    await Promise.all(
      orphanedStations.map(async (station) => {
        await deleteGrantsOn(ctx, { type: "radioStation", id: station._id });
        await store.deleteStation(station._id);
        await ctx.scheduler.runAfter(0, internal.music.radio.purge, { stationId: station._id });
      }),
    );

    return { deleted: orphanedStations.length, done: false };
  }

  const favorites = await store.take(
    "radioFavorites",
    (q) => q.withIndex("by_user", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (favorites.length > 0) {
    await Promise.all(favorites.map((row) => store.deleteFavorite(row._id)));

    return { deleted: favorites.length, done: false };
  }

  const recentStations = await store.take(
    "radioRecentStations",
    (q) => q.withIndex("by_user_played", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (recentStations.length > 0) {
    await Promise.all(recentStations.map((row) => store.deleteRecentStation(row._id)));

    return { deleted: recentStations.length, done: false };
  }

  const timers = await store.take(
    "musicSleepTimers",
    (q) => q.withIndex("by_user", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (timers.length > 0) {
    await Promise.all(timers.map((row) => store.deleteTimer(row._id)));

    return { deleted: timers.length, done: false };
  }

  const queues = await store.take(
    "playQueues",
    (q) => q.withIndex("by_user", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (queues.length > 0) {
    await Promise.all(queues.map((row) => store.deleteQueue(row._id)));

    return { deleted: queues.length, done: false };
  }

  const queueEntries = await store.take(
    "playQueueEntries",
    (q) => q.withIndex("by_queue_order", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (queueEntries.length > 0) {
    await Promise.all(queueEntries.map((row) => store.deleteQueueEntry(row._id)));

    return { deleted: queueEntries.length, done: false };
  }

  const likes = await store.take(
    "likes",
    (q) => q.withIndex("by_user_liked", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (likes.length > 0) {
    await Promise.all(likes.map((row) => store.deleteLike(row._id)));

    return { deleted: likes.length, done: false };
  }

  const plays = await store.take(
    "plays",
    (q) => q.withIndex("by_user_played", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (plays.length > 0) {
    await Promise.all(plays.map((row) => store.deletePlay(row._id)));

    return { deleted: plays.length, done: false };
  }

  const trackPlays = await store.take(
    "trackPlays",
    (q) => q.withIndex("by_user_track", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (trackPlays.length > 0) {
    await Promise.all(trackPlays.map((row) => store.deleteListening("trackPlays", row._id)));

    return { deleted: trackPlays.length, done: false };
  }

  const albumPlays = await store.take(
    "albumPlays",
    (q) => q.withIndex("by_user_album", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (albumPlays.length > 0) {
    await Promise.all(albumPlays.map((row) => store.deleteListening("albumPlays", row._id)));

    return { deleted: albumPlays.length, done: false };
  }

  const artistPlays = await store.take(
    "artistPlays",
    (q) => q.withIndex("by_user_artist", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (artistPlays.length > 0) {
    await Promise.all(artistPlays.map((row) => store.deleteListening("artistPlays", row._id)));

    return { deleted: artistPlays.length, done: false };
  }

  const listens = await store.take(
    "listens",
    (q) => q.withIndex("by_user_started", (index) => index.eq("userId", userId)),
    PURGE_BATCH,
  );

  if (listens.length > 0) {
    await Promise.all(listens.map((row) => store.deleteListen(row._id)));

    return { deleted: listens.length, done: false };
  }

  return { deleted: 0, done: true };
};
