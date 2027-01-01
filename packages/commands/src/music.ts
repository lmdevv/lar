import { timingTransformSources } from "@lar-media/contracts/timing-transform";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import type { Validator } from "convex/values";

import { mutation, query } from "./command.ts";
import type { Command } from "./command.ts";

const nullable = <T, FieldPaths extends string>(validator: Validator<T, "required", FieldPaths>) =>
  v.union(validator, v.null());

/**
 * Artwork as a path on the media server with its shareable `image` ticket, which a client prefixes
 * with the media server's address; null when there is none.
 */
const artUrl = nullable(v.string());

/**
 * One artist a song or an album credits: the artist's id and the name as the tags spell it there.
 * A tag that names several artists in one string, such as "Mora & JHAYCO", credits each of them
 * when one is credited on their own elsewhere in the library, or when a manager split it.
 */
const credit = v.object({ artistId: v.id("artists"), name: v.string() });

/** Every artist a song or an album credits, in order. Absent from a server before credits. */
const credits = v.optional(v.array(credit));

/** How a manager corrected a credit: `together` keeps it one artist, `split` always splits it. */
const creditOverride = v.union(v.literal("together"), v.literal("split"));

/** Non-destructive linear timeline transform applied to a track's synced lyrics on read. */
const timingTransform = v.object({
  offsetMs: v.number(),
  rateScale: v.optional(v.number()),
  source: v.union(...timingTransformSources.map((source) => v.literal(source))),
  confidence: v.optional(v.number()),
});

/**
 * A song's public facts: what anyone who may play it sees, a guest included. Nothing in it is
 * personal to whoever asks.
 */
const trackFacts = v.object({
  id: v.id("tracks"),
  title: v.string(),
  /** The artist as the tags name it. */
  artist: v.string(),
  /** The first artist it credits. */
  artistId: v.id("artists"),
  credits,
  album: v.string(),
  albumId: v.id("albums"),
  trackNumber: nullable(v.number()),
  discNumber: nullable(v.number()),
  durationMs: v.number(),
  codec: v.string(),
  lossless: v.boolean(),
  bitrate: nullable(v.number()),
  sampleRate: nullable(v.number()),
  bitDepth: nullable(v.number()),
  artUrl,
});

/** A song as the music commands answer it, and as a music group session's queue shows it. */
export const track = v.object({
  ...trackFacts.fields,
  /** Whether you like it. */
  liked: v.boolean(),
});

const albumCard = v.object({
  id: v.id("albums"),
  title: v.string(),
  /** The album artist as the tags name it. */
  artist: v.string(),
  /** The first artist it credits. */
  artistId: v.id("artists"),
  credits,
  year: nullable(v.number()),
  artUrl,
  trackCount: v.number(),
});

/**
 * An album's public facts: its card, length, genre, and format, which anyone who may play it sees,
 * a guest included.
 */
const albumFacts = v.object({
  album: albumCard,
  durationMs: v.number(),
  genre: nullable(v.string()),
  format: v.string(),
});

const artistArtworkSlot = v.union(v.literal("portrait"), v.literal("cover"));

const artistArtworkSource = v.union(v.literal("manual"), v.literal("sidecar"), v.literal("remote"));

const artistCard = v.object({
  id: v.id("artists"),
  name: v.string(),
  /** Albums on disk crediting the artist. */
  albumCount: v.number(),
  /** Songs on disk crediting the artist, on their own albums or others'. */
  trackCount: v.optional(v.number()),
  artUrl,
  /** Dedicated artist portrait artwork URL, or null when none is stored. */
  portraitUrl: v.optional(artUrl),
  /** Dedicated wide artist cover banner URL, or null when none is stored. */
  coverUrl: v.optional(artUrl),
  /** Winning source of the artist's dedicated portrait, or null when none is stored. */
  portraitSource: v.optional(nullable(artistArtworkSource)),
  /** Winning source of the artist's dedicated cover banner, or null when none is stored. */
  coverSource: v.optional(nullable(artistArtworkSource)),
});

/**
 * A mix Home offers: an artist's (`key` is the artist's id), a genre's (the genre as tagged), or a
 * decade's (its first year, such as `1990`).
 */
const mixKind = v.union(v.literal("artist"), v.literal("genre"), v.literal("decade"));

/** Someone named on shared things: a playlist's owner, or who added a song. */
const contributor = v.object({ id: v.id("users"), name: v.string() });

/** Nobody besides the people it is shared with (`private`), or everyone on the server (`shared`). */
const playlistVisibility = v.union(v.literal("private"), v.literal("shared"));

/** A person a playlist is shared with plays it (`viewer`) or also changes its songs. */
const playlistRole = v.union(v.literal("viewer"), v.literal("collaborator"));

const playlist = v.object({
  id: v.id("playlists"),
  name: v.string(),
  description: nullable(v.string()),
  trackCount: v.number(),
  durationMs: v.number(),
  /** Up to four covers of songs you may play, for its mosaic. */
  artUrls: v.array(v.string()),
  updatedAt: v.number(),
  /** Null when the owner's account is gone. */
  owner: nullable(contributor),
  visibility: playlistVisibility,
  /** Whether it is shared with anyone by name. */
  sharedWithPeople: v.boolean(),
  /** What you may do with it. */
  access: v.union(v.literal("owner"), v.literal("collaborator"), v.literal("viewer")),
});

const playlistEntry = v.object({
  itemId: v.id("playlistItems"),
  addedAt: v.number(),
  /** The song; null when you may not play it (`no_access`). */
  track: nullable(track),
  durationMs: v.number(),
  /** False when the song cannot play here: its file is `missing`, or you have `no_access`. */
  available: v.boolean(),
  reason: nullable(v.union(v.literal("missing"), v.literal("no_access"))),
  /** Null when their account is gone. */
  addedBy: nullable(contributor),
});

const repeatMode = v.union(v.literal("off"), v.literal("all"), v.literal("one"));

/**
 * How one start of a song ended: `finished` played to its end, `skipped` gave way to another song
 * before its end, and `stopped` ended there with nothing after it, as a pause that closed the app,
 * or playback moving to another device.
 */
const listenEnd = v.union(v.literal("finished"), v.literal("skipped"), v.literal("stopped"));

/** How the listener played one start of a song, as their device kept it. */
const listenFacts = {
  /**
   * Song time heard, in milliseconds: a pause, a stall, or a seek ahead adds nothing. The server
   * keeps it in whole milliseconds up to a day.
   */
  heardMs: v.number(),
  end: listenEnd,
  /** Added to the queue by autoplay, not by the listener. */
  autoplay: v.boolean(),
  /** Played while following a group session. */
  session: v.boolean(),
  /** The device's offset from UTC when the start began, in minutes east. */
  utcOffsetMinutes: v.number(),
};

const lyricTime = { startMs: v.number(), endMs: nullable(v.number()) };

const lyricLine = v.object({
  text: v.string(),
  ...lyricTime,
  /** Set only when the source timed each word. */
  words: nullable(v.array(v.object({ text: v.string(), ...lyricTime }))),
  /** The singer, when the source marks one. */
  voice: nullable(v.string()),
});

/** One version of a song's lyrics: from a file beside it, a tag inside it, or LRCLIB. */
const lyricSet = v.object({
  kind: v.union(v.literal("main"), v.literal("translation"), v.literal("pronunciation")),
  /** A BCP 47 tag, such as `en` or `pt-BR`, or null for none. */
  lang: nullable(v.string()),
  origin: v.union(
    v.object({
      type: v.literal("sidecar"),
      fileName: v.string(),
      format: v.union(
        v.literal("lrc"),
        v.literal("elrc"),
        v.literal("ttml"),
        v.literal("vtt"),
        v.literal("srt"),
        v.literal("txt"),
        v.literal("lyricsfile"),
      ),
    }),
    v.object({
      type: v.literal("embedded"),
      tag: v.union(
        v.literal("id3:USLT"),
        v.literal("id3:SYLT"),
        v.literal("vorbis:LYRICS"),
        v.literal("vorbis:UNSYNCEDLYRICS"),
        v.literal("vorbis:SYNCEDLYRICS"),
        v.literal("mp4:lyr"),
        v.literal("other"),
      ),
    }),
    /** The LRCLIB record the server looked the song up in. */
    v.object({ type: v.literal("lrclib"), recordId: v.number() }),
  ),
  body: v.union(
    v.object({ type: v.literal("synced"), lines: v.array(lyricLine) }),
    v.object({ type: v.literal("plain"), text: v.string() }),
  ),
});

/** Where the lyrics a song shows came from: its own files and tags, or LRCLIB. */
const lyricsSource = v.union(v.literal("file"), v.literal("lrclib"));

const stationId = v.id("radioStations");

const radioStation = v.object({
  id: stationId,
  ownerId: v.id("users"),
  name: v.string(),
  stationuuid: nullable(v.string()),
  artUrl,
  shared: v.boolean(),
  canEdit: v.boolean(),
  favorite: v.boolean(),
  lastPlayedAt: nullable(v.number()),
});

const radioTicket = { stationId, ticket: v.string(), expiresAt: v.number() };

const sleepTarget = v.union(
  v.object({ mode: v.literal("timed"), endsAt: v.number() }),
  v.object({ mode: v.literal("song"), itemKey: v.string() }),
  v.object({ mode: v.literal("album"), albumId: v.id("albums") }),
);

const sleepTimer = v.object({ id: v.id("musicSleepTimers"), target: sleepTarget });

/** The songs a command takes, in order: at most 2,000. */
const trackIds = v.array(v.id("tracks"));

/**
 * The songs a call left for the next: one call takes as many as it can read within Convex's
 * limits, so send these again until none are left.
 */
const rest = trackIds;

/**
 * The music commands (D23, D62). What each person keeps (playlists, likes, plays, the queue) is
 * theirs alone; a playlist is shared through the core's grants. Jams and moving playback between
 * devices are the core's group sessions and Connect (`core.ts`).
 */
export const music = [
  query("music.playback.get", {
    summary:
      "Describe the album of a track or album you may play, and the track for a track, with ticketed artwork",
    scope: "music:play",
    args: {
      item: v.union(
        v.object({ type: v.literal("track"), id: v.id("tracks") }),
        v.object({ type: v.literal("album"), id: v.id("albums") }),
      ),
    },
    result: v.union(
      v.object({ kind: v.literal("album"), ...albumFacts.fields }),
      v.object({ kind: v.literal("track"), ...albumFacts.fields, track: trackFacts }),
    ),
  }),
  query("music.playback.tracks", {
    summary: "Page only the songs on disk you may play in this album, in disc and track order",
    scope: "music:play",
    args: { albumId: v.id("albums"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(trackFacts),
  }),
  query("music.library.home", {
    summary:
      "Show your music home: recently added and recently played albums, recently played artists, and library totals",
    scope: "music:read",
    args: {},
    result: v.object({
      recentlyAdded: v.array(albumCard),
      recentlyPlayed: v.array(albumCard),
      recentlyPlayedArtists: v.array(artistCard),
      stats: v.object({
        tracks: v.number(),
        albums: v.number(),
        artists: v.number(),
        durationMs: v.number(),
      }),
    }),
  }),
  query("music.library.personal", {
    summary:
      "Show shelves built from what you play: albums to pick again, songs on repeat, top artists, favorites you have not played in a while, albums you never played, and mixes",
    scope: "music:read",
    args: {},
    result: v.object({
      /** Up to 8 albums you play most now. */
      quickPicks: v.array(albumCard),
      /** Up to 20 songs you played 3 times or more and keep playing now. */
      onRepeat: v.array(track),
      /** Up to 12 artists you play most now, one per name across libraries. */
      topArtists: v.array(artistCard),
      /** Up to 20 of your 200 most played songs, played 5 times or more, not in the last 60 days. */
      forgotten: v.array(track),
      /** Up to 12 albums added over 14 days ago that you never played, newest first. */
      neverPlayed: v.array(albumCard),
      /** Up to 6 mixes of what you play, each able to fill 15 songs; play one with music.library.mix. */
      mixes: v.array(v.object({ kind: mixKind, key: v.string(), title: v.string(), artUrl })),
    }),
  }),
  query("music.library.mix", {
    summary:
      "Pick up to 50 songs you may play for a mix from music.library.personal, shuffled the same way all day",
    scope: "music:read",
    args: {
      kind: mixKind,
      /** The mix's key, as music.library.personal answers it. */
      key: v.string(),
      /** Today as YYYY-MM-DD on your device: the same day keeps the same songs and order. */
      day: v.string(),
    },
    result: v.object({ title: v.string(), trackIds: v.array(v.id("tracks")) }),
  }),
  query("music.library.search", {
    summary: "Search the songs, albums, and artists you may play",
    scope: "music:read",
    args: {
      query: v.string(),
      /** Results of each kind, 1 to 50; 20 when omitted. */
      limit: v.optional(v.number()),
    },
    result: v.object({
      tracks: v.array(track),
      albums: v.array(albumCard),
      artists: v.array(artistCard),
    }),
  }),
  query("music.albums.list", {
    summary: "List the albums you may play, newest first",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(albumCard),
  }),
  query("music.albums.get", {
    summary: "Show an album: its artist, year, length, genre, and format",
    scope: "music:read",
    args: { albumId: v.id("albums") },
    result: albumFacts,
  }),
  query("music.albums.tracks", {
    summary: "List an album's songs on disk in disc and track order",
    scope: "music:read",
    args: { albumId: v.id("albums"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(track),
  }),
  query("music.artists.list", {
    summary: "List the artists you may play, by name",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(artistCard),
  }),
  query("music.artists.get", {
    summary: "Show an artist and their top songs",
    scope: "music:read",
    args: { artistId: v.id("artists") },
    result: v.object({ artist: artistCard, topTracks: v.array(track) }),
  }),
  query("music.artists.albums", {
    summary: "List the albums crediting an artist, newest year first",
    scope: "music:read",
    args: { artistId: v.id("artists"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(albumCard),
  }),
  query("music.artists.tracks", {
    summary:
      "List the songs on disk you may play that credit an artist, theirs and the ones they feature on, by title",
    scope: "music:read",
    args: { artistId: v.id("artists"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(track),
  }),
  mutation("music.artists.requestArtwork", {
    summary:
      "Request a background remote artwork lookup for an artist you can see when portrait or cover banner artwork is missing",
    does: "adds",
    scope: "music:read",
    args: { artistId: v.id("artists") },
    result: v.object({ queued: v.boolean() }),
  }),
  mutation("music.artists.setArtworkOverride", {
    summary:
      "Pin artwork already in an artist's music library, by its hash, as their manual portrait or cover banner in a library you manage",
    does: "edits",
    scope: "music:edit",
    args: { artistId: v.id("artists"), slot: artistArtworkSlot, artHash: v.string() },
    result: v.object({ released: v.array(v.string()) }),
  }),
  mutation("music.artists.clearArtworkOverride", {
    summary:
      "Clear a manual portrait or cover banner override for an artist in a music library you manage so sidecar or remote artwork takes over",
    does: "edits",
    scope: "music:edit",
    args: { artistId: v.id("artists"), slot: artistArtworkSlot },
    result: v.object({ released: v.array(v.string()) }),
  }),
  mutation("music.artists.refreshArtwork", {
    summary:
      "Force a fresh remote artwork lookup for an artist in a music library you manage without overwriting manual or sidecar artwork",
    does: "adds",
    scope: "music:edit",
    args: { artistId: v.id("artists") },
    result: v.object({ queued: v.boolean() }),
  }),
  query("music.artists.artworkStatus", {
    summary:
      "Show remote artist artwork lookup settings, configured provider keys, and active lookup job counts (owners and admins)",
    scope: "music:edit",
    args: {},
    result: v.object({
      remote: v.boolean(),
      hasAudioDbApiKey: v.boolean(),
      hasFanartApiKey: v.boolean(),
      queuedJobs: v.number(),
      runningJobs: v.number(),
    }),
  }),
  mutation("music.artists.configureArtwork", {
    summary:
      "Configure remote artist artwork lookups and optional TheAudioDB or Fanart.tv API keys (owners and admins)",
    does: "edits",
    scope: "music:edit",
    args: {
      remote: v.boolean(),
      audioDbApiKey: v.optional(nullable(v.string())),
      fanartApiKey: v.optional(nullable(v.string())),
    },
    result: v.null(),
  }),
  mutation("music.artists.backfillArtwork", {
    summary:
      "Look up remote artwork for every artist in the music libraries you can read that needs a portrait or cover banner (owners and admins)",
    does: "adds",
    scope: "music:edit",
    args: {},
    result: v.object({ libraries: v.number() }),
  }),
  query("music.tracks.list", {
    summary: "List the songs you may play, by title",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(track),
  }),
  query("music.tracks.get", {
    summary: "Show a song you may see: its title, artist, and album",
    scope: "music:read",
    args: { trackId: v.id("tracks") },
    result: track,
  }),
  query("music.radio.list", {
    summary: "List your stations and the stations shared with your household",
    scope: "music:read",
    tool: "household",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(radioStation),
  }),
  query("music.radio.get", {
    summary: "Show a saved station and your listening status",
    scope: "music:read",
    tool: "household",
    args: { stationId },
    result: radioStation,
  }),
  mutation("music.radio.create", {
    summary:
      "Save an HTTP or HTTPS radio station privately by default, or preview a directory station for ten minutes",
    does: "adds",
    scope: "music:edit",
    tool: "household",
    args: {
      name: v.string(),
      url: v.string(),
      stationuuid: v.optional(v.string()),
      /** JPEG or PNG data URLs up to 32 KiB each. */
      favicon: v.optional(v.string()),
      artwork: v.optional(v.string()),
      shared: v.optional(v.boolean()),
      preview: v.optional(v.boolean()),
    },
    result: v.object({ stationId }),
  }),
  mutation("music.radio.update", {
    summary: "Edit a station or replace its artwork with a JPEG or PNG data URL of up to 32 KiB",
    does: "edits",
    scope: "music:edit",
    tool: "household",
    args: {
      stationId,
      name: v.optional(v.string()),
      url: v.optional(v.string()),
      stationuuid: v.optional(nullable(v.string())),
      favicon: v.optional(nullable(v.string())),
      artwork: v.optional(nullable(v.string())),
    },
    result: v.null(),
  }),
  mutation("music.radio.share", {
    summary: "Make your station private or give your household listening or editing access",
    does: "edits",
    scope: "music:edit",
    refusesKeys: true,
    args: {
      stationId,
      access: v.union(v.literal("private"), v.literal("view"), v.literal("edit")),
    },
    result: v.null(),
  }),
  mutation("music.radio.remove", {
    summary: "Delete a radio station",
    does: "deletes",
    scope: "music:edit",
    tool: "household",
    args: { stationId },
    result: v.null(),
  }),
  mutation("music.radio.favorite", {
    summary: "Add a station to your favorites or remove it",
    does: "adds",
    scope: "music:play",
    tool: "household",
    args: { stationId, favorite: v.boolean() },
    result: v.null(),
  }),
  query("music.radio.recent", {
    summary: "List your last twenty radio stations, most recent first",
    scope: "music:read",
    tool: "household",
    args: {},
    result: v.array(radioStation),
  }),
  mutation("music.radio.test", {
    summary: "Get a ticket and path to test a station without adding it to recent stations",
    does: "adds",
    scope: "music:play",
    tool: "household",
    args: { stationId },
    result: v.object({ ...radioTicket, testPath: v.string() }),
  }),
  mutation("music.radio.play", {
    summary: "Get a ticket and paths for a station's live audio and title updates",
    does: "adds",
    scope: "music:play",
    tool: "household",
    args: { stationId },
    result: v.object({ ...radioTicket, streamPath: v.string(), metadataPath: v.string() }),
  }),
  query("music.playlists.list", {
    summary: "List your playlists, most recently changed first",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(playlist),
  }),
  query("music.playlists.shared", {
    summary: "List playlists other people shared with you by name",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(playlist),
  }),
  query("music.playlists.get", {
    summary: "Show a playlist: yours, one shared with you, or one shared with everyone",
    scope: "music:read",
    args: { playlistId: v.id("playlists") },
    result: playlist,
  }),
  query("music.playlists.items", {
    summary: "List a playlist's songs in order, with the ones you cannot play greyed out",
    scope: "music:read",
    args: { playlistId: v.id("playlists"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(playlistEntry),
  }),
  mutation("music.playlists.create", {
    summary: "Create a playlist, with songs to start it",
    does: "adds",
    scope: "music:edit",
    args: {
      /** 1 to 120 printable characters. */
      name: v.string(),
      /** Up to 500 characters; empty for none. */
      description: v.optional(v.string()),
      trackIds: v.optional(trackIds),
    },
    /** `rest` holds the songs left to add with `music.playlists.addTracks`. */
    result: v.object({ playlistId: v.id("playlists"), rest }),
  }),
  mutation("music.playlists.update", {
    summary: "Rename a playlist you own or change its description; an empty description clears it",
    does: "edits",
    scope: "music:edit",
    args: {
      playlistId: v.id("playlists"),
      name: v.optional(v.string()),
      description: v.optional(v.string()),
    },
    result: v.null(),
  }),
  mutation("music.playlists.remove", {
    summary: "Delete a playlist you own",
    does: "deletes",
    scope: "music:edit",
    args: { playlistId: v.id("playlists") },
    result: v.null(),
  }),
  mutation("music.playlists.addTracks", {
    summary:
      "Add songs to the end of a playlist you own or collaborate on (2,000 songs at most); send any songs left in rest again",
    does: "adds",
    scope: "music:edit",
    args: { playlistId: v.id("playlists"), trackIds },
    result: v.object({ itemIds: v.array(v.id("playlistItems")), rest }),
  }),
  mutation("music.playlists.removeItem", {
    summary: "Remove an entry from a playlist you own or collaborate on",
    does: "edits",
    scope: "music:edit",
    args: { playlistId: v.id("playlists"), itemId: v.id("playlistItems") },
    result: v.null(),
  }),
  mutation("music.playlists.moveItem", {
    summary:
      "Move a playlist entry to just after another (--after-item-id), or to the top when none is given",
    does: "edits",
    scope: "music:edit",
    args: {
      playlistId: v.id("playlists"),
      itemId: v.id("playlistItems"),
      afterItemId: v.optional(v.id("playlistItems")),
    },
    result: v.null(),
  }),
  query("music.playlists.sharing", {
    summary: "Show who a playlist you own is shared with",
    scope: "music:edit",
    args: { playlistId: v.id("playlists") },
    result: v.object({
      visibility: playlistVisibility,
      people: v.array(v.object({ person: contributor, role: playlistRole })),
    }),
  }),
  mutation("music.playlists.share", {
    summary:
      "Share a playlist you own with someone as a viewer (default) or a collaborator, who adds, removes, and reorders songs",
    does: "edits",
    scope: "music:edit",
    refusesKeys: true,
    args: {
      playlistId: v.id("playlists"),
      userId: v.id("users"),
      role: v.optional(playlistRole),
    },
    result: v.null(),
  }),
  mutation("music.playlists.unshare", {
    summary:
      "Stop sharing a playlist with someone, or leave one shared with you; naming no one stops sharing it at all",
    does: "edits",
    scope: "music:edit",
    args: { playlistId: v.id("playlists"), userId: v.optional(v.id("users")) },
    result: v.null(),
  }),
  mutation("music.playlists.visibility", {
    summary:
      "Make a playlist you own private, or shared: everyone on this server can open and play it",
    does: "edits",
    scope: "music:edit",
    refusesKeys: true,
    args: { playlistId: v.id("playlists"), visibility: playlistVisibility },
    result: v.null(),
  }),
  query("music.likes.list", {
    summary: "List the songs you like, newest first",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(track),
  }),
  mutation("music.likes.set", {
    summary: "Like or unlike a song",
    does: "adds",
    scope: "music:play",
    args: { trackId: v.id("tracks"), liked: v.boolean() },
    result: v.null(),
  }),
  query("music.history.list", {
    summary: "List the songs you played, most recent first",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(v.object({ playedAt: v.number(), track })),
  }),
  query("music.history.listens", {
    summary:
      "List every start of a song you played and how it ended, early skips included, most recent start first",
    scope: "music:read",
    args: { paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        trackId: v.id("tracks"),
        albumId: v.id("albums"),
        /** The song's title, artist, and album as they were when the start was recorded. */
        title: v.string(),
        artist: v.string(),
        album: v.string(),
        /** The song's length when the start was recorded. */
        durationMs: v.number(),
        /** The `music.play.start` it first played from; null for a downloaded copy. */
        playbackId: nullable(v.string()),
        /** When it began and ended, server time. */
        startedAt: v.number(),
        endedAt: v.number(),
        /** The device it played on; null for an API key or an app that registered none. */
        deviceId: nullable(v.id("devices")),
        ...listenFacts,
      }),
    ),
  }),
  query("music.sleep.get", {
    summary: "Show your Music sleep timer, including when a timed fade starts in Unix milliseconds",
    scope: "music:play",
    args: {},
    result: nullable(sleepTimer),
  }),
  mutation("music.sleep.set", {
    summary:
      "Fade out and pause after 1 to 1439 minutes, or at the end of the current song or album",
    does: "adds",
    scope: "music:play",
    args: {
      mode: v.union(v.literal("timed"), v.literal("song"), v.literal("album")),
      minutes: v.optional(v.number()),
    },
    result: sleepTimer,
  }),
  mutation("music.sleep.cancel", {
    summary: "Cancel your Music sleep timer, including a fade in progress",
    does: "adds",
    scope: "music:play",
    args: { id: v.optional(v.id("musicSleepTimers")) },
    result: v.null(),
  }),
  mutation("music.sleep.finish", {
    summary: "Report a song or album boundary from the device playing your Music timer",
    does: "adds",
    scope: "music:play",
    refusesKeys: true,
    args: { id: v.id("musicSleepTimers"), itemKey: v.string() },
    result: v.boolean(),
  }),
  query("music.queue.get", {
    summary:
      "Show your queue: the entry playing, how many there are, shuffle, repeat, and autoplay",
    scope: "music:play",
    args: {},
    result: v.object({
      /** The entry playing; null for an empty queue. */
      current: nullable(v.id("playQueueEntries")),
      count: v.number(),
      shuffle: v.boolean(),
      repeat: repeatMode,
      /** Whether songs like the last one join when the queue runs out. */
      autoplay: v.boolean(),
      /**
       * Moves on with every change to the queue or its entries, so a `music.queue.list` page of
       * the same revision lists this queue.
       */
      revision: v.number(),
      /** Whether jump accepts withRevision and can confirm the exact write. */
      jumpReturnsRevision: v.optional(v.boolean()),
    }),
  }),
  query("music.queue.list", {
    summary: "List your queue's entries in play order",
    scope: "music:play",
    args: { paginationOpts: paginationOptsValidator },
    result: v.object({
      ...paginationResultValidator(
        v.object({
          itemId: v.id("playQueueEntries"),
          /** Added by autoplay when the queue ran out, not by you. */
          autoplay: v.boolean(),
          track,
        }),
      ).fields,
      /** The revision of the queue this page lists, as `music.queue.get` answers it. */
      revision: v.number(),
    }),
  }),
  mutation("music.queue.play", {
    summary:
      "Replace your queue with songs (2,000 at most, 1,000 kept) and play the one at --index, the first by default; --shuffle or --no-shuffle turns shuffle on or off with it",
    does: "adds",
    scope: "music:play",
    args: {
      trackIds,
      index: v.optional(v.number()),
      /** Shuffle for the new queue, and for the queue after it; absent keeps shuffle as it is. */
      shuffle: v.optional(v.boolean()),
    },
    result: v.object({ current: v.id("playQueueEntries") }),
  }),
  mutation("music.queue.add", {
    summary:
      "Add songs to your queue: --next plays them after the current song, otherwise they go after your other queued songs (before autoplay); send any songs left in rest again with --after-item-id set to the last item id added so far",
    does: "adds",
    scope: "music:play",
    args: {
      trackIds,
      next: v.optional(v.boolean()),
      /**
       * Where a call that sends `rest` again goes on: right after this entry, the last one the calls
       * before added, so the songs keep their order. None when they added none yet.
       */
      afterItemId: v.optional(v.id("playQueueEntries")),
    },
    result: v.object({ itemIds: v.array(v.id("playQueueEntries")), rest }),
  }),
  mutation("music.queue.remove", {
    summary: "Remove an entry from your queue",
    does: "adds",
    scope: "music:play",
    args: { itemId: v.id("playQueueEntries") },
    result: v.null(),
  }),
  mutation("music.queue.move", {
    summary:
      "Move a queue entry to just after another (--after-item-id), or to the top when none is given",
    does: "adds",
    scope: "music:play",
    args: { itemId: v.id("playQueueEntries"), afterItemId: v.optional(v.id("playQueueEntries")) },
    result: v.null(),
  }),
  mutation("music.queue.clear", {
    summary: "Clear everything after the current song",
    does: "adds",
    scope: "music:play",
    args: {},
    result: v.null(),
  }),
  mutation("music.queue.jump", {
    summary: "Make a queue entry the one playing",
    does: "adds",
    scope: "music:play",
    args: { itemId: v.id("playQueueEntries"), withRevision: v.optional(v.boolean()) },
    result: nullable(v.number()),
  }),
  mutation("music.queue.shuffle", {
    summary: "Turn shuffle on or off",
    does: "adds",
    scope: "music:play",
    args: { on: v.boolean() },
    result: v.null(),
  }),
  mutation("music.queue.repeat", {
    summary: "Set repeat to off, all, or one",
    does: "adds",
    scope: "music:play",
    args: { mode: repeatMode },
    result: v.null(),
  }),
  mutation("music.queue.autoplay", {
    summary:
      "Turn autoplay on or off: when the queue runs out, play the same artist, then genre, then era",
    does: "adds",
    scope: "music:play",
    args: { on: v.boolean() },
    result: v.null(),
  }),
  query("music.lyrics.get", {
    summary: "Get a song's lyrics, timed line by line when its lyrics are synced",
    scope: "music:play",
    args: { trackId: v.id("tracks") },
    result: v.union(
      v.object({ status: v.literal("none") }),
      /** LRCLIB answered that the song has no lyrics. */
      v.object({ status: v.literal("instrumental") }),
      /**
       * The server is still looking the song up on LRCLIB, which may find synced lyrics; until
       * then, the song's own plain lyrics, if any.
       */
      v.object({ status: v.literal("pending"), fallback: nullable(lyricSet) }),
      v.object({
        status: v.literal("synced"),
        /** The song's own files and tags always win over LRCLIB. */
        source: lyricsSource,
        main: lyricSet,
        /** The song's other lyric sets: translations, pronunciations, and other main lyrics. */
        extras: v.array(lyricSet),
        /** Active non-destructive timing transform applied to the returned timestamps, when set. */
        timing: v.optional(timingTransform),
      }),
      v.object({
        status: v.literal("plain"),
        source: lyricsSource,
        main: lyricSet,
        extras: v.array(lyricSet),
      }),
    ),
  }),
  mutation("music.lyrics.setTiming", {
    summary:
      "Set or clear a non-destructive timing transform (offsetMs and optional rateScale) for a song's synced lyrics",
    does: "edits",
    scope: "music:edit",
    args: {
      trackId: v.id("tracks"),
      /** Offset in milliseconds (-120000 to 120000); omit with `reset: true` to clear. */
      offsetMs: v.optional(v.number()),
      /** Optional playback rate multiplier (0.9 to 1.1); defaults to 1. */
      rateScale: v.optional(v.number()),
      /** Clear any saved timing transform and restore the lyrics' original timestamps. */
      reset: v.optional(v.boolean()),
    },
    result: nullable(timingTransform),
  }),
  query("music.lyrics.status", {
    summary:
      "Show whether the server looks up lyrics on LRCLIB for songs without synced lyrics (owners and admins)",
    scope: "music:edit",
    args: {},
    result: v.object({ remote: v.boolean() }),
  }),
  mutation("music.lyrics.configure", {
    summary:
      "Turn lyrics lookups on LRCLIB on or off (owners and admins); while off, no request reaches LRCLIB, and lyrics already found keep showing",
    does: "edits",
    scope: "music:edit",
    args: { remote: v.boolean() },
    result: v.null(),
  }),
  mutation("music.lyrics.backfill", {
    summary:
      "Look up lyrics on LRCLIB for every song in the music libraries you can read that has no synced lyrics of its own (owners and admins)",
    does: "adds",
    scope: "music:edit",
    args: {},
    result: v.object({ libraries: v.number() }),
  }),
  query("music.credits.list", {
    summary:
      "List the artist credits in a music library you manage that name several artists, how each resolves, and how it was corrected",
    scope: "music:edit",
    args: { libraryId: v.id("libraries"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(
      v.object({
        /** The credit as the tags write it, such as "Mora & JHAYCO". */
        name: v.string(),
        /** The artists it credits now: itself, or the artists it splits into. */
        artists: v.array(v.string()),
        override: nullable(creditOverride),
        /** Songs and albums whose tags name it. */
        uses: v.number(),
      }),
    ),
  }),
  query("music.credits.overrides", {
    summary: "List the corrections to artist credits in a music library you manage",
    scope: "music:edit",
    args: { libraryId: v.id("libraries"), paginationOpts: paginationOptsValidator },
    result: paginationResultValidator(v.object({ name: v.string(), mode: creditOverride })),
  }),
  mutation("music.credits.setOverride", {
    summary:
      "Correct an artist credit in a music library you manage: together keeps it one artist, also inside longer credits; split always splits it",
    does: "edits",
    scope: "music:edit",
    args: {
      libraryId: v.id("libraries"),
      /** A credit with separators, such as "Zion & Lennox"; case does not matter. */
      name: v.string(),
      mode: creditOverride,
    },
    result: v.null(),
  }),
  mutation("music.credits.removeOverride", {
    summary:
      "Remove a correction to an artist credit in a music library you manage, so the library's evidence decides it again",
    does: "edits",
    scope: "music:edit",
    args: { libraryId: v.id("libraries"), name: v.string() },
    result: v.null(),
  }),
  mutation("music.play.start", {
    summary: "Start a song: get a stream ticket for it in this session",
    does: "adds",
    scope: "music:play",
    args: { trackId: v.id("tracks") },
    result: v.object({
      trackId: v.id("tracks"),
      /** This start's own playback id, which `music.play.report` carries. */
      playbackId: v.string(),
      startedAt: v.number(),
      /** A personal `play` ticket for the song, naming this session; at most 6 hours. */
      ticket: v.string(),
      expiresAt: v.number(),
    }),
  }),
  mutation("music.play.report", {
    summary: "Record that you listened to a song you started, once per start, in your history",
    does: "adds",
    scope: "music:play",
    args: {
      trackId: v.id("tracks"),
      /** `playbackId` from the `music.play.start` this playback came from. */
      playbackId: v.string(),
    },
    result: v.object({ recorded: v.boolean() }),
  }),
  mutation("music.play.reportOffline", {
    summary:
      "Record songs a device played offline in your history (500 at most); a play sent again records once",
    does: "adds",
    scope: "music:play",
    args: {
      plays: v.array(
        v.object({
          trackId: v.id("tracks"),
          /** When the song started, by the device's clock. */
          playedAt: v.number(),
        }),
      ),
      /**
       * How far the server's clock runs ahead of the device's, in whole milliseconds, as the device
       * measured it on a round trip to `core.server.time`; each play's time moves by it.
       */
      clockOffsetMs: v.optional(v.number()),
      /**
       * The device's clock as it sent this, from app builds that send no `clockOffsetMs`: the
       * server takes the time since then for the device's skew.
       */
      sentAt: v.optional(v.number()),
    },
    result: v.object({ recorded: v.number() }),
  }),
  mutation("music.play.end", {
    summary:
      "Record how starts of songs you played ended (50 at most), early skips included; a start sent again records once",
    does: "adds",
    scope: "music:play",
    args: {
      listens: v.array(
        v.object({
          trackId: v.id("tracks"),
          /**
           * `playbackId` from the `music.play.start` the start first played from, which records it
           * once; null for a downloaded copy, which records once by its track and `startedAt`.
           */
          playbackId: nullable(v.string()),
          /** When the start began playing, by the device's clock. */
          startedAt: v.number(),
          /** When it ended, by the device's clock. */
          endedAt: v.number(),
          ...listenFacts,
        }),
      ),
      /**
       * How far the server's clock runs ahead of the device's, in whole milliseconds, as the device
       * measured it on a round trip to `core.server.time`; each time moves by it. 0 for times on
       * the server's clock.
       */
      clockOffsetMs: v.number(),
    },
    result: v.object({ recorded: v.number() }),
  }),
] as const satisfies ReadonlyArray<Command>;
