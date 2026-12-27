import { register } from "../../commands/music/artists";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { holdKind } from "../core/jobs/store";
import { fail } from "../core/lib/errors";
import { paginateAtMost } from "../core/lib/paginate";
import { requireServer } from "../core/permissions/authorize";
import { reachOf } from "../core/permissions/grants";
import { callBudget } from "../movies/reads";
import { ALBUM_FACTS, requireArtist, requireManagedArtist, walkMusicLibraries } from "./access";
import { isHashInUse } from "./art";
import { dropArtistLayer, pinArtistArtwork, recomputeArtistArtwork } from "./artistArtwork";
import {
  artistArtworkSettingsOf,
  discoverMore,
  enqueueArtistArtwork,
  remoteArtistArtworkOn,
  startBackfill,
} from "./artistArtworkLookups";
import { NO_COST, meterFrom } from "./budget";
import { TABLE_BYTES } from "./fit";
import { trackFacts } from "./items";
import { libraryPage } from "./merged";
import { phasedPage } from "./phased";
import type { LibraryList } from "./merged";
import {
  ARTIST_ART_ALBUMS,
  ARTIST_ART_READS,
  artistArt,
  catalogPresenter,
  likedAmong,
  musicPresenter,
} from "./present";
import { TRACK_ROW_BYTES, pageRowsFor } from "./reads";
import { musicStore } from "./write";

/** What one artist of a list reads besides its library's grants: the artist and its library. */
const ARTIST_ROW_READS = 2;

/** Links to an artist's songs the top songs read. */
const TOP_TRACKS_READ = 200;

/** Songs a release before credits filed under an artist that the top songs read. */
const TOP_TRACKS_BEFORE = 100;

/** Top songs an artist's page shows. */
const TOP_TRACKS = 10;

/** What one album of an artist's page reads: its link and the album. Its library is the artist's. */
const ARTIST_ALBUM_READS = 2;

/** What one song of an artist's songs reads: its link, the song, and whether the caller likes it. */
const ARTIST_TRACK_READS = 3;

/**
 * Artists by name, in one library (`by_library_key`) or in every one (`by_key`). An artist that no
 * album or song on disk credits does not show.
 */
const byName = (db: DatabaseReader): LibraryList<Doc<"artists">, string> => ({
  order: "asc",
  key: (artist) => artist.key,
  keyFrom: (text) => text,
  rowBytes: TABLE_BYTES.artists,
  inLibrary: (libraryId: Id<"libraries">) => ({
    atKey: async (key, tie, count) =>
      db
        .query("artists")
        .withIndex("by_library_key", (q) =>
          q.eq("libraryId", libraryId).eq("key", key).gt("tie", tie),
        )
        .take(count),
    pastKey: async (key, count) =>
      db
        .query("artists")
        .withIndex("by_library_key", (q) => {
          const inIt = q.eq("libraryId", libraryId);

          return key === null ? inIt : inIt.gt("key", key);
        })
        .take(count),
  }),
  everywhere: {
    atKey: async (key, tie, count) =>
      db
        .query("artists")
        .withIndex("by_key", (q) => q.eq("key", key).gt("tie", tie))
        .take(count),
    pastKey: async (key, count) =>
      db
        .query("artists")
        .withIndex("by_key", (q) => (key === null ? q : q.gt("key", key)))
        .take(count),
  },
  shows: (artist, gate) =>
    (artist.albumCount > 0 || (artist.trackCount ?? 0) > 0) && gate.admits(ALBUM_FACTS),
  // The albums an artist's artwork falls back to (`artistArt`).
  shown: ARTIST_ART_READS,
  rowReads: ARTIST_ROW_READS + 3 * ARTIST_ART_ALBUMS,
});

export const {
  list,
  get,
  albums,
  tracks,
  requestArtwork,
  setArtworkOverride,
  clearArtworkOverride,
  refreshArtwork,
  artworkStatus,
  configureArtwork,
  backfillArtwork,
} = register({
  list: async (ctx, { paginationOpts }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const page = await libraryPage(ctx.db, reach, byName(ctx.db), paginationOpts);
    const present = catalogPresenter(ctx.db, reach);

    return {
      ...page,
      page: await Promise.all(
        page.page.map(async (artist) => present.artist(artist, await artistArt(ctx.db, artist))),
      ),
    };
  },
  get: async (ctx, { artistId }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: artist, gate } = await requireArtist(ctx.db, reach, artistId);

    const [links, before] = await Promise.all([
      ctx.db
        .query("trackArtists")
        .withIndex("by_artist_title", (q) => q.eq("artistId", artist._id))
        .take(TOP_TRACKS_READ),
      ctx.db
        .query("tracks")
        .withIndex("by_artist", (q) => q.eq("artistId", artist._id).eq("tagsReader", undefined))
        .take(TOP_TRACKS_BEFORE),
    ]);

    const shows = (track: Doc<"tracks"> | null): track is Doc<"tracks"> =>
      track !== null && !track.missing && gate.admits(trackFacts(track));

    const linked = await Promise.all(links.map(async (link) => ctx.db.get(link.trackId)));
    const candidates = [...linked, ...before].filter(shows);

    const ranked = await Promise.all(
      candidates.map(async (track) => {
        const plays = await ctx.db
          .query("trackPlays")
          .withIndex("by_user_track", (q) => q.eq("userId", caller.userId).eq("trackId", track._id))
          .first();

        return { track, count: plays?.count ?? 0 };
      }),
    );

    const top = ranked
      .toSorted(
        (left, right) =>
          right.count - left.count ||
          (left.track.titleKey === right.track.titleKey
            ? left.track.tie.localeCompare(right.track.tie)
            : left.track.titleKey < right.track.titleKey
              ? -1
              : 1),
      )
      .slice(0, TOP_TRACKS)
      .map(({ track }) => track);

    const liked = await likedAmong(
      ctx.db,
      caller.userId,
      top.map((track) => track._id),
    );

    const present = catalogPresenter(ctx.db, reach);

    return {
      artist: await present.artist(artist, await artistArt(ctx.db, artist)),
      topTracks: await Promise.all(
        top.map(async (track) => present.track(track, liked.has(track._id))),
      ),
    };
  },
  albums: async (ctx, { artistId, paginationOpts }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: artist } = await requireArtist(ctx.db, reach, artistId);
    const rows = pageRowsFor(reach, ARTIST_ALBUM_READS, TABLE_BYTES.albums);

    const page = await phasedPage<Doc<"albums">>(
      paginationOpts,
      async (options) => {
        const found = await paginateAtMost(
          ctx,
          {
            table: "albumArtists",
            index: "by_artist_year",
            where: [["artistId", artist._id]],
            order: "desc",
          },
          options,
          rows,
        );

        const listed = await Promise.all(found.page.map(async (link) => ctx.db.get(link.albumId)));

        return { ...found, page: listed.filter((album) => album !== null) };
      },
      async (options) =>
        paginateAtMost(
          ctx,
          {
            table: "albums",
            index: "by_artist_year",
            where: [
              ["artistId", artist._id],
              ["artistKey", undefined],
            ],
            order: "desc",
          },
          options,
          rows,
        ),
    );

    const present = catalogPresenter(ctx.db, reach);

    return {
      ...page,
      page: await Promise.all(
        page.page
          .filter((album) => album.trackCount > 0)
          .map(async (album) => present.album(album)),
      ),
    };
  },
  tracks: async (ctx, { artistId, paginationOpts }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: artist, gate } = await requireArtist(ctx.db, reach, artistId);
    const rows = pageRowsFor(reach, ARTIST_TRACK_READS, TRACK_ROW_BYTES);

    const page = await phasedPage<Doc<"tracks">>(
      paginationOpts,
      async (options) => {
        const found = await paginateAtMost(
          ctx,
          {
            table: "trackArtists",
            index: "by_artist_title",
            where: [["artistId", artist._id]],
          },
          options,
          rows,
        );

        const listed = await Promise.all(found.page.map(async (link) => ctx.db.get(link.trackId)));

        return { ...found, page: listed.filter((track) => track !== null) };
      },
      async (options) =>
        paginateAtMost(
          ctx,
          {
            table: "tracks",
            index: "by_artist",
            where: [
              ["artistId", artist._id],
              ["tagsReader", undefined],
            ],
          },
          options,
          rows,
        ),
    );

    const shown = page.page.filter((track) => !track.missing && gate.admits(trackFacts(track)));

    const liked = await likedAmong(
      ctx.db,
      caller.userId,
      shown.map((track) => track._id),
    );

    const present = musicPresenter();

    return {
      ...page,
      page: await Promise.all(
        shown.map(async (track) => present.track(track, liked.has(track._id))),
      ),
    };
  },
  requestArtwork: async (ctx, { artistId }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: artist } = await requireArtist(ctx.db, reach, artistId);

    // Opening an artist asks, and a guest's visit never sends anything to a provider.
    if (caller.role === "guest") return { queued: false };

    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const settings = await artistArtworkSettingsOf(ctx.db);

    return { queued: await enqueueArtistArtwork(ctx, store, artist, settings) };
  },
  setArtworkOverride: async (ctx, { artistId, slot, artHash }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: artist } = await requireManagedArtist(ctx.db, reach, artistId);

    if (!(await isHashInUse(ctx.db, artHash, artist.libraryId))) {
      return fail(
        "invalid_args",
        "Artwork hash must be the SHA-256 digest of artwork this music library already uses",
      );
    }

    return pinArtistArtwork(musicStore(ctx.db, meterFrom(NO_COST)), artist, slot, artHash);
  },
  clearArtworkOverride: async (ctx, { artistId, slot }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: artist } = await requireManagedArtist(ctx.db, reach, artistId);
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const released = await dropArtistLayer(ctx, store, artist._id, slot, "manual");

    await recomputeArtistArtwork(store, artist._id);
    await enqueueArtistArtwork(ctx, store, artist, await artistArtworkSettingsOf(ctx.db));

    return { released: [...released] };
  },
  refreshArtwork: async (ctx, { artistId }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const { row: artist } = await requireManagedArtist(ctx.db, reach, artistId);
    const settings = await artistArtworkSettingsOf(ctx.db);

    if (!settings.remote) {
      return fail(
        "conflict",
        "Remote artist artwork lookups are off. Turn them on with music.artists.configureArtwork first",
      );
    }

    const store = musicStore(ctx.db, meterFrom(NO_COST));

    return { queued: await enqueueArtistArtwork(ctx, store, artist, settings, { force: true }) };
  },
  artworkStatus: async (ctx, _args, caller) => {
    requireServer(caller, "configureArtistArtwork");

    const [settings, queued, running] = await Promise.all([
      artistArtworkSettingsOf(ctx.db),
      ctx.db
        .query("jobs")
        .withIndex("by_kind_status", (q) =>
          q.eq("payload.kind", "music.artistArtwork").eq("status", "queued"),
        )
        .take(500),
      ctx.db
        .query("jobs")
        .withIndex("by_kind_status", (q) =>
          q.eq("payload.kind", "music.artistArtwork").eq("status", "running"),
        )
        .take(100),
    ]);

    return {
      remote: settings.remote,
      hasAudioDbApiKey: settings.audioDbApiKey !== null,
      hasFanartApiKey: settings.fanartApiKey !== null,
      queuedJobs: queued.length,
      runningJobs: running.length,
    };
  },
  configureArtwork: async (ctx, { remote, audioDbApiKey, fanartApiKey }, caller) => {
    requireServer(caller, "configureArtistArtwork");

    await musicStore(ctx.db, meterFrom(NO_COST)).setArtistArtworkSettings({
      remote,
      audioDbApiKey,
      fanartApiKey,
    });

    await holdKind(ctx, "music.artistArtwork", !remote);

    return null;
  },
  backfillArtwork: async (ctx, _args, caller) => {
    requireServer(caller, "configureArtistArtwork");

    if (!(await remoteArtistArtworkOn(ctx.db))) {
      return fail(
        "conflict",
        "Remote artist artwork lookups are off. Turn them on with music.artists.configureArtwork first",
      );
    }

    const reach = await reachOf(ctx.db, caller);
    const walked = await walkMusicLibraries(ctx.db, reach, callBudget(reach));

    await startBackfill(ctx, walked.gates);

    if (!walked.complete) await discoverMore(ctx, caller.userId, walked.cursor);

    return { libraries: walked.gates.length };
  },
});
