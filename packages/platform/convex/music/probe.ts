import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import type { Infer } from "convex/values";

import { level } from "../../commands/access";
import { callerScope } from "../../commands/scopes";
import { internalMutation, internalQuery } from "../_generated/server";
import { callerOfSession } from "../core/auth/caller";
import { claimFolders } from "../core/folders";
import { fail } from "../core/lib/errors";
import { inOrder } from "../core/lib/inOrder";
import { paginate } from "../core/lib/paginate";
import { grantCreator, requireItems } from "../core/permissions/grants";
import { contentActions } from "../core/permissions/policy";
import { itemCount, withLibraryItems } from "../core/scans";
import { CALL_COST, NO_COST, cost, meterFrom } from "./budget";
import { catalogBatch } from "./catalog";
import { rechecksFor } from "./credits";
import { forgetFor } from "./listening";
import { trackFacts } from "./items";
import { activeJobFor } from "../core/jobs/store";
import { lookupOf } from "./lyricLookups";
import { restPage, tracksPage } from "./purge";
import { totalNames, totalsOf } from "./totals";
import { localLyricSet } from "./validators";
import type { ScannedTrack } from "./validators";
import { musicStore } from "./write";

/**
 * The stack suite's seam into the music catalog, as `movies/probe.ts` is for movies: a seed of
 * tracks written through the catalog batch without a scan, `open` and `page`, which decide tracks
 * through `requireItems` as the music commands will, and reads of the rows and totals a test
 * checks. The server never calls it.
 */

const SEED_MAX = 200;

const seededTrack = v.object({
  name: v.string(),
  explicit: v.boolean(),
  /** The album it files under, `Seed Album` when absent. */
  album: v.optional(v.string()),
  /** Its artist, `Seed Artist` when absent. */
  artist: v.optional(v.string()),
  /** Its artists as separate tag values, two or more, which it credits each of. */
  artists: v.optional(v.array(v.string())),
  /** Its genre tag, none when absent. */
  genre: v.optional(v.string()),
  /** Its year tag, none when absent. */
  year: v.optional(v.number()),
});

/**
 * A seeded song as a scan would send it: one second of FLAC by `Seed Artist` unless it names an
 * artist, without lyrics.
 */
const scannedOf = (folder: string, track: Infer<typeof seededTrack>): ScannedTrack => {
  const scanned: ScannedTrack = {
    path: `${folder}/${track.name}.flac`,
    size: 1000,
    mtimeMs: 0,
    title: track.name,
    artist: track.artist ?? "Seed Artist",
    album: track.album ?? "Seed Album",
    durationMs: 1000,
    codec: "flac",
    lossless: true,
    explicit: track.explicit,
    lyricsFiles: "",
    lyricsReader: 1,
    lyrics: [],
    tagsReader: 1,
  };

  if (track.artists !== undefined) scanned.artists = track.artists;

  if (track.genre !== undefined) scanned.genre = track.genre;

  if (track.year !== undefined) scanned.year = track.year;

  return scanned;
};

/**
 * Makes music libraries managed by `managerId`, each with a folder of its own and tracks in it,
 * explicit or not, written through the catalog batch so every count and total moves, and queues
 * no scan.
 *
 * @throws Error when asked for none or more than 200 libraries.
 */
export const seed = internalMutation({
  args: {
    managerId: v.id("users"),
    libraries: v.array(v.object({ name: v.string(), items: v.array(seededTrack) })),
    /** People given `view` on every library made, as a share would. */
    viewers: v.optional(v.array(v.id("users"))),
  },
  returns: v.array(
    v.object({
      libraryId: v.id("libraries"),
      folder: v.string(),
      itemIds: v.array(v.id("tracks")),
    }),
  ),
  handler: async (ctx, { managerId, libraries, viewers }) => {
    if (libraries.length === 0 || libraries.length > SEED_MAX) {
      throw new Error(`seed makes 1 to ${SEED_MAX} libraries; got ${libraries.length}`);
    }

    const seeded = await inOrder(libraries, async ({ name, items }) => {
      const libraryId = await ctx.db.insert("libraries", { name, kind: "music", lastScan: null });
      const folder = `/probe/${libraryId}`;

      await claimFolders(ctx, libraryId, [folder]);
      await grantCreator(ctx, { type: "library", id: libraryId }, managerId);
      await inOrder(viewers ?? [], async (viewerId) =>
        ctx.db.insert("grants", {
          resourceType: "library",
          resourceId: libraryId,
          principal: viewerId,
          level: "view",
        }),
      );

      const itemIds = await withLibraryItems(ctx, libraryId, async () => {
        const batch = catalogBatch(
          musicStore(ctx.db, meterFrom(NO_COST)),
          libraryId,
          rechecksFor(ctx, libraryId),
          forgetFor(ctx),
        );

        const written = await inOrder(items, async (item) => batch.upsert(scannedOf(folder, item)));

        const settled = await batch.finish();

        return { ...settled, value: [...written] };
      });

      return { libraryId, folder, itemIds };
    });

    return [...seeded];
  },
});

const opened = v.object({ itemId: v.id("tracks"), path: v.string(), level });

/** Opens a track as a session would through a command that declares `scope`. */
export const open = internalQuery({
  args: {
    sessionId: v.id("authSessions"),
    scope: callerScope,
    action: v.union(...contentActions.map((action) => v.literal(action))),
    itemId: v.id("tracks"),
  },
  returns: opened,
  handler: async (ctx, { sessionId, scope, action, itemId }) => {
    const caller = await callerOfSession(ctx.db, sessionId, scope);
    const track = (await ctx.db.get(itemId)) ?? fail("not_found", "No such track");
    const gate = await requireItems(ctx, caller, action, track.libraryId);

    if (!gate.admits(trackFacts(track))) fail("not_found", "No such track");

    return { itemId: track._id, path: track.path, level: gate.level };
  },
});

/** One page of a library's tracks a session sees, by path, as a track list would page them. */
export const page = internalQuery({
  args: {
    sessionId: v.id("authSessions"),
    scope: callerScope,
    libraryId: v.id("libraries"),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(opened),
  handler: async (ctx, { sessionId, scope, libraryId, paginationOpts }) => {
    const caller = await callerOfSession(ctx.db, sessionId, scope);
    const gate = await requireItems(ctx, caller, "view", libraryId);

    const found = await paginate(
      ctx.db,
      {
        table: "tracks",
        index: "by_library_path",
        range: (q) => q.eq("libraryId", libraryId),
      },
      paginationOpts,
    );

    return {
      ...found,
      page: found.page
        .filter((track) => gate.admits(trackFacts(track)))
        .map((track) => ({ itemId: track._id, path: track.path, level: gate.level })),
    };
  },
});

const totals = v.object({
  tracks: v.number(),
  albums: v.number(),
  artists: v.number(),
  durationMs: v.number(),
});

/** A library's totals as its counters hold them. */
export const counted = internalQuery({
  args: { libraryId: v.id("libraries") },
  returns: totals,
  handler: (ctx, { libraryId }) => totalsOf(ctx.db, libraryId),
});

/**
 * Whether any shard of the library's album, artist, or duration totals is left, or its track
 * total, the core's item count, holds anything.
 */
export const hasTotals = internalQuery({
  args: { libraryId: v.id("libraries") },
  returns: v.boolean(),
  handler: async (ctx, { libraryId }) => {
    const shards = await Promise.all(
      totalNames(libraryId).map(async (name) =>
        ctx.db
          .query("counters")
          .withIndex("by_name_shard", (q) => q.eq("name", name))
          .first(),
      ),
    );

    return shards.some((shard) => shard !== null) || (await itemCount(ctx.db, libraryId)) !== 0;
  },
});

const ROWS_PAGE = 500;

/**
 * One page of a library's tracks as a test recounts them from the rows: how many rows, how many
 * on disk and their length, the albums those on disk file under, and the artists they and those
 * albums credit. A test sums the pages and compares them with the counters.
 */
export const rows = internalQuery({
  args: { libraryId: v.id("libraries"), cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    rows: v.number(),
    present: v.number(),
    durationMs: v.number(),
    albumIds: v.array(v.id("albums")),
    artistIds: v.array(v.id("artists")),
    continueCursor: v.string(),
    isDone: v.boolean(),
  }),
  handler: async (ctx, { libraryId, cursor }) => {
    const found = await paginate(
      ctx.db,
      {
        table: "tracks",
        index: "by_library_path",
        range: (q) => q.eq("libraryId", libraryId),
      },
      { numItems: ROWS_PAGE, cursor },
    );

    const onDisk = found.page.filter((track) => !track.missing);
    const albumIds = [...new Set(onDisk.map((track) => track.albumId))];
    const albums = await Promise.all(albumIds.map(async (albumId) => ctx.db.get(albumId)));

    const credited = [...onDisk, ...albums.filter((album) => album !== null)].flatMap(
      (row) => row.credits?.map((credit) => credit.artistId) ?? [row.artistId],
    );

    return {
      rows: found.page.length,
      present: onDisk.length,
      durationMs: onDisk.reduce((sum, track) => sum + track.durationMs, 0),
      albumIds,
      artistIds: [...new Set(credited)],
      continueCursor: found.continueCursor,
      isDone: found.isDone,
    };
  },
});

const CATALOG_ROWS_MAX = 1000;

/** Up to 1,000 of a library's albums as a test lists them: title, artist, and tracks on disk. */
export const albumList = internalQuery({
  args: { libraryId: v.id("libraries") },
  returns: v.array(v.object({ title: v.string(), artistName: v.string(), trackCount: v.number() })),
  handler: async (ctx, { libraryId }) =>
    (
      await ctx.db
        .query("albums")
        .withIndex("by_library_added", (q) => q.eq("libraryId", libraryId))
        .take(CATALOG_ROWS_MAX)
    ).map(({ title, artistName, trackCount }) => ({ title, artistName, trackCount })),
});

/** How many album and artist rows a library holds, up to 1,000 each. */
export const catalogRows = internalQuery({
  args: { libraryId: v.id("libraries") },
  returns: v.object({ albums: v.number(), artists: v.number() }),
  handler: async (ctx, { libraryId }) => {
    const [albums, artists] = await Promise.all([
      ctx.db
        .query("albums")
        .withIndex("by_library_added", (q) => q.eq("libraryId", libraryId))
        .take(CATALOG_ROWS_MAX),
      ctx.db
        .query("artists")
        .withIndex("by_library_key", (q) => q.eq("libraryId", libraryId))
        .take(CATALOG_ROWS_MAX),
    ]);

    return { albums: albums.length, artists: artists.length };
  },
});

/** How many of `trackIds` still have a track row, and how many a lyrics row. */
export const leftOf = internalQuery({
  args: { trackIds: v.array(v.id("tracks")) },
  returns: v.object({ tracks: v.number(), lyrics: v.number() }),
  handler: async (ctx, { trackIds }) => {
    const left = await Promise.all(
      trackIds.map(async (trackId) => ({
        track: (await ctx.db.get(trackId)) !== null,
        lyrics:
          (await ctx.db
            .query("localLyrics")
            .withIndex("by_track", (q) => q.eq("trackId", trackId))
            .first()) !== null,
      })),
    );

    return {
      tracks: left.filter((one) => one.track).length,
      lyrics: left.filter((one) => one.lyrics).length,
    };
  },
});

/** A track's lyrics rows, up to 8, each its id and its sets. */
export const lyricRows = internalQuery({
  args: { trackId: v.id("tracks") },
  returns: v.array(v.object({ id: v.id("localLyrics"), sets: v.array(localLyricSet) })),
  handler: async (ctx, { trackId }) =>
    (
      await ctx.db
        .query("localLyrics")
        .withIndex("by_track", (q) => q.eq("trackId", trackId))
        .take(8)
    ).map((row) => ({ id: row._id, sets: row.sets })),
});

/** How many artwork layers, lookup rows, and queued lookups an artist has, up to 20 each. */
export const artistArtworkLeft = internalQuery({
  args: { artistId: v.id("artists") },
  returns: v.object({ layers: v.number(), lookups: v.number(), queued: v.number() }),
  handler: async (ctx, { artistId }) => {
    const [layers, lookups, queued] = await Promise.all([
      ctx.db
        .query("artistArtwork")
        .withIndex("by_artist", (q) => q.eq("artistId", artistId))
        .take(20),
      ctx.db
        .query("artistArtworkLookups")
        .withIndex("by_artist", (q) => q.eq("artistId", artistId))
        .take(20),
      ctx.db
        .query("jobs")
        .withIndex("by_artist_status", (q) =>
          q.eq("payload.artistId", artistId).eq("status", "queued"),
        )
        .take(20),
    ]);

    return { layers: layers.length, lookups: lookups.length, queued: queued.length };
  },
});

/** A track as a test checks it: its album and artist, and whether it is on disk. */
export const track = internalQuery({
  args: { trackId: v.id("tracks") },
  returns: v.union(
    v.null(),
    v.object({
      path: v.string(),
      albumId: v.id("albums"),
      artistId: v.id("artists"),
      missing: v.boolean(),
      explicit: v.boolean(),
      artHash: v.union(v.string(), v.null()),
      lyricsBytes: v.union(v.number(), v.null()),
      lyricsHash: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, { trackId }) => {
    const found = await ctx.db.get(trackId);

    return found === null
      ? null
      : {
          path: found.path,
          albumId: found.albumId,
          artistId: found.artistId,
          missing: found.missing,
          explicit: found.explicit,
          artHash: found.artHash,
          lyricsBytes: found.lyricsBytes,
          lyricsHash: found.lyricsHash,
        };
  },
});

/** A library's track ids at `paths`, in order, null where it has none. */
export const trackIdsAt = internalQuery({
  args: { libraryId: v.id("libraries"), paths: v.array(v.string()) },
  returns: v.array(v.union(v.id("tracks"), v.null())),
  handler: (ctx, { libraryId, paths }) =>
    Promise.all(
      paths.map(
        async (path) =>
          (
            await ctx.db
              .query("tracks")
              .withIndex("by_library_path", (q) => q.eq("libraryId", libraryId).eq("path", path))
              .first()
          )?._id ?? null,
      ),
    ),
});

/**
 * Runs one page of the music purge's tracks stage, or of a removed library's last stage, and
 * schedules nothing, so a test can act between pages.
 */
export const purgePage = internalMutation({
  args: {
    libraryId: v.id("libraries"),
    stage: v.union(v.literal("tracks"), v.literal("rest")),
    cursor: v.union(v.string(), v.null()),
    /** A smaller budget of index ranges than a call's, so a test can stop a page partway. */
    ranges: v.optional(v.number()),
  },
  returns: v.object({ cursor: v.union(v.string(), v.null()), more: v.boolean() }),
  handler: async (ctx, { libraryId, stage, cursor, ranges }) => {
    if (stage === "rest") return { cursor: null, more: await restPage(ctx, libraryId) };

    const limit =
      ranges === undefined
        ? CALL_COST
        : { ...CALL_COST, work: cost(ranges, CALL_COST.work.writes).work };

    const next = await tracksPage(ctx, libraryId, cursor, limit);

    return { cursor: next.cursor, more: next.more };
  },
});

const lookupJob = v.union(
  v.null(),
  v.object({
    jobId: v.id("jobs"),
    status: v.union(v.literal("queued"), v.literal("running")),
    attempts: v.number(),
    strikes: v.number(),
    waitUntil: v.union(v.number(), v.null()),
  }),
);

/**
 * Each track's LRCLIB lookup as a test checks it: the lookup queued or running for its tags now,
 * the answer stored for it and whether that answer is for its tags now, and how many LRCLIB rows
 * it has. A gone track answers null.
 */
export const lookups = internalQuery({
  args: { trackIds: v.array(v.id("tracks")) },
  returns: v.array(
    v.union(
      v.null(),
      v.object({
        job: lookupJob,
        answer: v.union(
          v.null(),
          v.object({
            status: v.union(v.literal("found"), v.literal("instrumental"), v.literal("miss")),
            current: v.boolean(),
          }),
        ),
        rows: v.number(),
      }),
    ),
  ),
  handler: (ctx, { trackIds }) =>
    Promise.all(
      trackIds.map(async (trackId) => {
        const song = await ctx.db.get(trackId);

        const answers = await ctx.db
          .query("lrclibLyrics")
          .withIndex("by_track", (q) => q.eq("trackId", trackId))
          .take(8);

        if (song === null) return null;

        const lookup = await lookupOf(song);
        const job = lookup === null ? null : await activeJobFor(ctx.db, lookup);
        const [row] = answers;

        return {
          job:
            job === null || (job.status !== "queued" && job.status !== "running")
              ? null
              : {
                  jobId: job._id,
                  status: job.status,
                  attempts: job.attempts,
                  strikes: job.strikes,
                  waitUntil: job.status === "queued" ? (job.waitUntil ?? null) : null,
                },
          answer:
            row === undefined
              ? null
              : { status: row.answer.status, current: row.revision === lookup?.revision },
          rows: answers.length,
        };
      }),
    ),
});

/** The `music.lyrics` kind's row: whether it is held and when its pause ends. */
export const lookupKind = internalQuery({
  args: {},
  returns: v.object({ held: v.boolean(), pausedUntil: v.union(v.number(), v.null()) }),
  handler: async (ctx) => {
    const row = await ctx.db
      .query("jobKinds")
      .withIndex("by_kind", (q) => q.eq("kind", "music.lyrics"))
      .unique();

    return { held: row?.held === true, pausedUntil: row?.pausedUntil ?? null };
  },
});

/** A track's LRCLIB rows' ids, up to 8. */
export const lrclibRowIds = internalQuery({
  args: { trackId: v.id("tracks") },
  returns: v.array(v.id("lrclibLyrics")),
  handler: async (ctx, { trackId }) =>
    (
      await ctx.db
        .query("lrclibLyrics")
        .withIndex("by_track", (q) => q.eq("trackId", trackId))
        .take(8)
    ).map((row) => row._id),
});

/** How many LRCLIB rows a track has, which outlive no deleted track. */
export const lrclibRowCount = internalQuery({
  args: { trackId: v.id("tracks") },
  returns: v.number(),
  handler: async (ctx, { trackId }) =>
    (
      await ctx.db
        .query("lrclibLyrics")
        .withIndex("by_track", (q) => q.eq("trackId", trackId))
        .take(8)
    ).length,
});

/** The statuses of a track's `music.lyrics` jobs, up to 16, which a purge leaves none queued of. */
export const lookupStatuses = internalQuery({
  args: { trackId: v.id("tracks") },
  returns: v.array(v.string()),
  handler: async (ctx, { trackId }) =>
    (
      await ctx.db
        .query("jobs")
        .withIndex("by_track_status", (q) => q.eq("payload.trackId", trackId))
        .take(16)
    ).map((job) => job.status),
});

/**
 * Stores plays as a release before the listening stats did: without `counted`, in no person's
 * stats, and with no catch-up scheduled, so a test runs `music/listening:catchUp` itself.
 */
export const uncountedPlays = internalMutation({
  args: {
    userId: v.id("users"),
    plays: v.array(v.object({ trackId: v.id("tracks"), playedAt: v.number() })),
  },
  returns: v.null(),
  handler: async (ctx, { userId, plays }) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));

    await inOrder(plays, async ({ trackId, playedAt }) => {
      const song = await store.get("tracks", trackId);

      if (song === null) throw new Error(`no track ${trackId}`);

      return store.insertPlay({
        userId,
        trackId,
        albumId: song.albumId,
        playedAt,
        playbackId: null,
        offlineAt: playedAt,
      });
    });

    return null;
  },
});

const tally = { count: v.number(), lastPlayedAt: v.number(), rank: v.number() };

/**
 * A person's listening stats as a test checks them: every row of theirs, and how many of their
 * plays are not in the stats yet.
 */
export const listeningOf = internalQuery({
  args: { userId: v.id("users") },
  returns: v.object({
    tracks: v.array(v.object({ id: v.id("tracks"), ...tally })),
    albums: v.array(v.object({ id: v.id("albums"), ...tally })),
    artists: v.array(v.object({ id: v.id("artists"), ...tally })),
    plays: v.number(),
    uncounted: v.number(),
  }),
  handler: async (ctx, { userId }) => {
    const [tracks, albums, artists, plays] = await Promise.all([
      ctx.db
        .query("trackPlays")
        .withIndex("by_user_track", (q) => q.eq("userId", userId))
        .collect(),
      ctx.db
        .query("albumPlays")
        .withIndex("by_user_album", (q) => q.eq("userId", userId))
        .collect(),
      ctx.db
        .query("artistPlays")
        .withIndex("by_user_artist", (q) => q.eq("userId", userId))
        .collect(),
      ctx.db
        .query("plays")
        .withIndex("by_user_played", (q) => q.eq("userId", userId))
        .collect(),
    ]);

    return {
      tracks: tracks.map((row) => ({
        id: row.trackId,
        count: row.count,
        lastPlayedAt: row.lastPlayedAt,
        rank: row.rank,
      })),
      albums: albums.map((row) => ({
        id: row.albumId,
        count: row.count,
        lastPlayedAt: row.lastPlayedAt,
        rank: row.rank,
      })),
      artists: artists.map((row) => ({
        id: row.artistId,
        count: row.count,
        lastPlayedAt: row.lastPlayedAt,
        rank: row.rank,
      })),
      plays: plays.length,
      uncounted: plays.filter((play) => play.counted !== true).length,
    };
  },
});

/** How many listening stats rows, every person's, count these songs, albums, and artists. */
export const statsLeft = internalQuery({
  args: {
    trackIds: v.array(v.id("tracks")),
    albumIds: v.array(v.id("albums")),
    artistIds: v.array(v.id("artists")),
  },
  returns: v.number(),
  handler: async (ctx, { trackIds, albumIds, artistIds }) => {
    const counts = await Promise.all([
      ...trackIds.map(
        async (trackId) =>
          (
            await ctx.db
              .query("trackPlays")
              .withIndex("by_track", (q) => q.eq("trackId", trackId))
              .collect()
          ).length,
      ),
      ...albumIds.map(
        async (albumId) =>
          (
            await ctx.db
              .query("albumPlays")
              .withIndex("by_album", (q) => q.eq("albumId", albumId))
              .collect()
          ).length,
      ),
      ...artistIds.map(
        async (artistId) =>
          (
            await ctx.db
              .query("artistPlays")
              .withIndex("by_artist", (q) => q.eq("artistId", artistId))
              .collect()
          ).length,
      ),
    ]);

    return counts.reduce((sum, count) => sum + count, 0);
  },
});
