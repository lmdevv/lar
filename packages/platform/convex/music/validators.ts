import { v } from "convex/values";
import type { Infer } from "convex/values";

import { nullable } from "../movies/validators";

const lyricWord = v.object({
  text: v.string(),
  startMs: v.number(),
  endMs: v.union(v.number(), v.null()),
});

const lyricLine = v.object({
  text: v.string(),
  startMs: v.number(),
  endMs: v.union(v.number(), v.null()),
  /** Set only when the source timed each word; never empty. */
  words: v.union(v.array(lyricWord), v.null()),
  /** The singer, when the source marks one (`v1`, `M`, a TTML agent). */
  voice: v.union(v.string(), v.null()),
});

const lyricBody = v.union(
  v.object({ _tag: v.literal("Synced"), lines: v.array(lyricLine) }),
  v.object({ _tag: v.literal("Plain"), text: v.string() }),
);

/**
 * One of a song's own lyric sets, from a file beside it or a tag inside it, never LRCLIB, which
 * `LocalLyricSet` in the contracts encodes. The validator checks its shape; `fit.ts` checks the
 * rest (language tags, non-empty text and lines) in plain TypeScript, since Convex functions do
 * without Effect.
 */
export const localLyricSet = v.object({
  kind: v.union(v.literal("main"), v.literal("translation"), v.literal("pronunciation")),
  /** A BCP 47 tag in canonical case, such as `en` or `pt-BR`, or null for none. */
  lang: v.union(v.string(), v.null()),
  origin: v.union(
    v.object({
      _tag: v.literal("Sidecar"),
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
      _tag: v.literal("Embedded"),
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
  ),
  body: lyricBody,
});

export type LocalLyricSet = Infer<typeof localLyricSet>;

/**
 * A lyric set LRCLIB returned for a song: a local set's kind, language, and body with the LRCLIB
 * record it came from, checked like a local set (`fit.ts`).
 */
export const lrclibLyricSet = v.object({
  kind: localLyricSet.fields.kind,
  lang: localLyricSet.fields.lang,
  origin: v.object({ _tag: v.literal("Lrclib"), recordId: v.number() }),
  body: lyricBody,
});

export type LrclibLyricSet = Infer<typeof lrclibLyricSet>;

/** A lyric set of either source, as `music.lyrics.get` chooses among them. */
export type LyricSet = LocalLyricSet | LrclibLyricSet;

/**
 * What LRCLIB answered for a song, as `music/lyricLookups:settle` takes it from the server: its
 * lyrics, that the song is instrumental, or that it holds no record for the song.
 */
export const lrclibAnswer = v.union(
  v.object({
    status: v.literal("found"),
    recordId: v.number(),
    /** Never empty; the server's reader puts the set a client shows first. */
    sets: v.array(lrclibLyricSet),
  }),
  v.object({ status: v.literal("instrumental"), recordId: v.number() }),
  v.object({ status: v.literal("miss") }),
);

export type LrclibAnswer = Infer<typeof lrclibAnswer>;

const lyricsFields = {
  /** The lyric files beside the file, as `name:size:mtime` joined by `/`; empty when none. */
  lyricsFiles: v.string(),
  /** The version of the server's lyrics reader that read them. */
  lyricsReader: v.number(),
  /** The file's own lyric sets, from its lyric files and tags; none when it has none. */
  lyrics: v.array(localLyricSet),
};

/**
 * One audio file a scan read, with its tags and its own lyrics, and whether its tags mark it
 * explicit, which a kid's explicit filter hides (D17).
 */
export const scannedTrack = v.object({
  ...lyricsFields,
  path: v.string(),
  size: v.number(),
  mtimeMs: v.number(),
  title: v.string(),
  /** The song's artist as a client shows it: its artist tag, or its separate values joined. */
  artist: v.string(),
  /**
   * The song's artists when its tags hold them as separate values, two or more: its credits as
   * they are, which no evidence splits further (ADR 0024, "Artist credits"). Absent when its tags
   * name its artists in one string.
   */
  artists: v.optional(v.array(v.string())),
  /** The album's artist when the tags name one; the album files under it, else under `artist`. */
  albumArtist: v.optional(v.string()),
  /** The album's artists when its tags hold them as separate values, two or more. */
  albumArtists: v.optional(v.array(v.string())),
  album: v.string(),
  trackNumber: v.optional(v.number()),
  discNumber: v.optional(v.number()),
  year: v.optional(v.number()),
  genre: v.optional(v.string()),
  durationMs: v.number(),
  codec: v.string(),
  lossless: v.boolean(),
  bitrate: v.optional(v.number()),
  sampleRate: v.optional(v.number()),
  bitDepth: v.optional(v.number()),
  /** The artwork the scan found for the file, embedded or beside it, as the server stores it. */
  artHash: v.optional(v.string()),
  /** The folder artwork file beside the file, as `path:size:mtime`, so replacing it rescans. */
  folderArt: v.optional(v.string()),
  explicit: v.boolean(),
  /** The version of the server's tag reader that read the file's tags and artists. */
  tagsReader: v.number(),
});

export type ScannedTrack = Infer<typeof scannedTrack>;

/** The lyrics a scan read again for a file whose audio did not change. */
export const scannedLyrics = v.object({ path: v.string(), ...lyricsFields });

export type ScannedLyrics = Infer<typeof scannedLyrics>;

/** A file the library knows, as a scan compares it with the disk. */
export const knownTrack = v.object({
  path: v.string(),
  size: v.number(),
  mtimeMs: v.number(),
  missing: v.boolean(),
  folderArt: nullable(v.string()),
  lyricsFiles: v.string(),
  lyricsReader: v.number(),
  /** The size of the file's own lyrics as stored, null when it has none. */
  lyricsBytes: nullable(v.number()),
  /**
   * The version of the server's tag reader that read the file's tags, 0 for a song stored before
   * the core kept it, so a newer reader reads the file again.
   */
  tagsReader: v.number(),
  durationMs: v.number(),
  title: v.string(),
  artist: v.string(),
  album: v.string(),
  /** The artist its album files under, which a guest credit on the song does not change. */
  albumArtist: v.string(),
  /** The album's artists when its tags list them separately, else empty. */
  albumArtists: v.array(v.string()),
});

/**
 * One artist a song or an album credits, in order: the artist's row and the name as the tags
 * spell it there (ADR 0024, "Artist credits").
 */
export const artistCredit = v.object({ artistId: v.id("artists"), name: v.string() });

export type ArtistCredit = Infer<typeof artistCredit>;

/**
 * Who sees an album in its genre: `everyone` when a song of it on disk is not explicit, or only
 * `unfiltered` people when every one is, whom no explicit filter limits (D17).
 */
export const genreAudience = v.union(v.literal("everyone"), v.literal("unfiltered"));

export type GenreAudience = Infer<typeof genreAudience>;

/** A manager's correction of how a library resolves one credit string (`creditOverrides`). */
export const creditOverride = v.union(v.literal("together"), v.literal("split"));

/** Which artwork slot on an artist: square/headshot `portrait` or wide hero `cover`. */
export const artistArtworkSlot = v.union(v.literal("portrait"), v.literal("cover"));

export type ArtistArtworkSlot = Infer<typeof artistArtworkSlot>;

/** Where a stored artist artwork layer came from. Precedence is `manual > sidecar > remote`. */
export const artistArtworkSource = v.union(
  v.literal("manual"),
  v.literal("sidecar"),
  v.literal("remote"),
);

export type ArtistArtworkSource = Infer<typeof artistArtworkSource>;

/** Outcome recorded in `artistArtworkLookups` for one lookup revision. */
export const artistArtworkStatus = v.union(
  v.literal("found"),
  v.literal("partial"),
  v.literal("miss"),
);

export type ArtistArtworkStatus = Infer<typeof artistArtworkStatus>;

/** One sidecar image discovered beside an artist folder: ArtStore hash and fingerprint key. */
export const artistSidecarImage = v.object({
  hash: v.string(),
  key: v.string(),
});

/** One artist's local folder sidecar artwork state sent by the scanner. */
export const artistSidecarSync = v.object({
  artistKey: v.string(),
  portrait: nullable(artistSidecarImage),
  cover: nullable(artistSidecarImage),
});

/** One stored artist sidecar key returned to the scanner for change detection. */
export const knownArtistSidecar = v.object({
  artistKey: v.string(),
  slot: artistArtworkSlot,
  sidecarKey: v.string(),
});

const remoteImage = nullable(v.object({ hash: v.string(), provider: v.string() }));

/** The remote images one lookup saved, by slot, null where it found none. */
const artistArtworkFound = v.object({ portrait: remoteImage, cover: remoteImage });

export type ArtistArtworkFound = Infer<typeof artistArtworkFound>;

/**
 * What one remote artist artwork try learned, as `music/artistArtworkLookups:settle` takes it. A
 * try that ended on a provider's trouble still brings the image it got for the other slot.
 */
export const artistArtworkTry = v.union(
  v.object({ outcome: v.literal("answered"), found: artistArtworkFound }),
  v.object({
    outcome: v.literal("failed"),
    error: v.string(),
    found: artistArtworkFound,
  }),
  v.object({
    outcome: v.literal("unavailable"),
    error: v.string(),
    pauseMs: v.number(),
    found: artistArtworkFound,
  }),
);

export type ArtistArtworkTry = Infer<typeof artistArtworkTry>;
