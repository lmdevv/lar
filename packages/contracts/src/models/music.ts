/**
 * Music as the server reads it from disk and sends it to the core's music scanner functions
 * (`music/scanner:*`): a song's tags, its own lyrics, and what a scan compares to skip unchanged
 * files. The core's `music/validators.ts` stores these shapes as they are.
 */
import { Option, Schema } from "effect";

import { ArtistId } from "../ids";

const LANG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/u;

/** A BCP 47 language tag in canonical case, such as `en`, `pt-BR`, or `ja-Latn`. */
export const Lang = Schema.String.check(Schema.isPattern(LANG)).pipe(Schema.brand("Lang"));

/** A language tag. */
export type Lang = typeof Lang.Type;

const decodeLang = Schema.decodeOption(Lang);

/** Tags that name no language: ID3's `XXX` filler, undetermined, and no linguistic content. */
const NO_LANGUAGE: ReadonlySet<string> = new Set(["xxx", "und", "zxx"]);

/**
 * Reads a language tag as files and tags write it (`eng`, `en_US`, `PT-br`) into its canonical
 * BCP 47 form. ISO 639-2 codes fold to their two-letter form where one exists (`eng` is `en`).
 *
 * @returns The language, or null when the text names none or is not a language tag.
 */
export const parseLang = (tag: string): Lang | null => {
  const candidate = tag.trim().replaceAll("_", "-");

  if (!LANG.test(candidate.toLowerCase())) return null;

  let canonical: string | undefined;

  try {
    [canonical] = Intl.getCanonicalLocales(candidate);
  } catch {
    return null;
  }

  if (canonical === undefined || NO_LANGUAGE.has(canonical)) return null;

  return Option.getOrNull(decodeLang(canonical));
};

/** A non-negative time in milliseconds. */
const Millis = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

/** One word or syllable of a line with its own timing. `text` keeps its surrounding spaces. */
export const LyricWord = Schema.Struct({
  text: Schema.String,
  startMs: Millis,
  endMs: Schema.NullOr(Millis),
});

/** One timed word. */
export interface LyricWord extends Schema.Schema.Type<typeof LyricWord> {}

/**
 * One timed line. `endMs` is null when the source gives no end; the line then lasts until the
 * next one starts. `words` is set only when the source timed each word, never estimated.
 * `voice` names the singer when the source marks one (`v1`, `M`, a TTML agent).
 */
export const LyricLine = Schema.Struct({
  text: Schema.String,
  startMs: Millis,
  endMs: Schema.NullOr(Millis),
  words: Schema.NullOr(Schema.NonEmptyArray(LyricWord)),
  voice: Schema.NullOr(Schema.String),
});

/** One timed line. */
export interface LyricLine extends Schema.Schema.Type<typeof LyricLine> {}

/** The words of a song: timed lines, sorted by start, or untimed plain text. */
export const LyricBody = Schema.TaggedUnion({
  Synced: { lines: Schema.NonEmptyArray(LyricLine) },
  Plain: { text: Schema.NonEmptyString },
});

/** A song's words. */
export type LyricBody = typeof LyricBody.Type;

/** The lyric file formats read from beside a song. `lyricsfile` is the Lyricsfile YAML format. */
export const LyricsFormat = Schema.Literals([
  "lrc",
  "elrc",
  "ttml",
  "vtt",
  "srt",
  "txt",
  "lyricsfile",
]);

/** A lyric file format. */
export type LyricsFormat = typeof LyricsFormat.Type;

/** The tag frame or field lyrics were embedded in. `other` covers every remaining tag format. */
export const EmbeddedLyricsTag = Schema.Literals([
  "id3:USLT",
  "id3:SYLT",
  "vorbis:LYRICS",
  "vorbis:UNSYNCEDLYRICS",
  "vorbis:SYNCEDLYRICS",
  "mp4:lyr",
  "other",
]);

/** A tag lyrics were embedded in. */
export type EmbeddedLyricsTag = typeof EmbeddedLyricsTag.Type;

/** What a lyric set is to the song: its words, a translation, or a pronunciation guide. */
export const LyricKind = Schema.Literals(["main", "translation", "pronunciation"]);

/** What a lyric set is to the song. */
export type LyricKind = typeof LyricKind.Type;

/** Where a song's own lyric set came from: a file beside it (its name only) or a tag inside it. */
export const LocalLyricOrigin = Schema.TaggedUnion({
  Sidecar: { fileName: Schema.NonEmptyString, format: LyricsFormat },
  Embedded: { tag: EmbeddedLyricsTag },
});

/** Where a song's own lyric set came from. */
export type LocalLyricOrigin = typeof LocalLyricOrigin.Type;

/** One version of a song's own lyrics, in one language, from a file beside it or a tag in it. */
export const LocalLyricSet = Schema.Struct({
  kind: LyricKind,
  lang: Schema.NullOr(Lang),
  origin: LocalLyricOrigin,
  body: LyricBody,
});

/** A song's own lyric set. */
export interface LocalLyricSet extends Schema.Schema.Type<typeof LocalLyricSet> {}

/** An LRCLIB record's id: a whole number above 0. */
export const LrclibRecordId = Schema.Int.check(Schema.isGreaterThan(0));

/** The LRCLIB record a lyric set came from. */
export const LrclibOrigin = Schema.TaggedStruct("Lrclib", { recordId: LrclibRecordId });

/** One version of a song's lyrics as LRCLIB holds it, with the record it came from. */
export const LrclibLyricSet = Schema.Struct({
  kind: LyricKind,
  lang: Schema.NullOr(Lang),
  origin: LrclibOrigin,
  body: LyricBody,
});

/** A lyric set LRCLIB returned. */
export interface LrclibLyricSet extends Schema.Schema.Type<typeof LrclibLyricSet> {}

/**
 * What LRCLIB answered for a song, as `music/lyricLookups:settle` takes it: its lyrics (never
 * none, the set a client shows first), that the song is instrumental, or no record for it.
 */
export const LrclibAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("found"),
    recordId: LrclibRecordId,
    sets: Schema.NonEmptyArray(LrclibLyricSet),
    /**
     * How far the song's audio puts the lyrics from where LRCLIB has them, in milliseconds: 0 when
     * they fit or no other place could be proven. Absent when the audio was not read.
     */
    audioShiftMs: Schema.optionalKey(Schema.Int),
  }),
  Schema.Struct({ status: Schema.Literal("instrumental"), recordId: LrclibRecordId }),
  Schema.Struct({ status: Schema.Literal("miss") }),
]);

/** What LRCLIB answered for a song. */
export type LrclibAnswer = typeof LrclibAnswer.Type;

const lyricsFields = {
  /** The lyric files beside the file, as `name:size:mtime` joined by `/`; empty when none. */
  lyricsFiles: Schema.String,
  /** The version of the server's lyrics reader that read them. */
  lyricsReader: Schema.Int,
  /** The file's own lyric sets, from its lyric files and tags; none when it has none. */
  lyrics: Schema.Array(LocalLyricSet),
};

/**
 * One audio file a scan read, with its tags and its own lyrics, as `music/scanner:upsert` takes
 * it. `path` is absolute and inside one of the library's folders.
 */
export const ScannedTrack = Schema.Struct({
  ...lyricsFields,
  path: Schema.String,
  size: Schema.Finite,
  mtimeMs: Schema.Finite,
  title: Schema.String,
  /** The song's artist as a client shows it: its artist tag, or its separate values joined. */
  artist: Schema.String,
  /**
   * The song's artists when its tags hold them as separate values, two or more, which the core
   * credits as they are; absent when its tags name its artists in one string.
   */
  artists: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The album's artist when the tags name one; the album files under it, else under `artist`. */
  albumArtist: Schema.optionalKey(Schema.String),
  /** The album's artists when its tags hold them as separate values, two or more. */
  albumArtists: Schema.optionalKey(Schema.Array(Schema.String)),
  album: Schema.String,
  trackNumber: Schema.optionalKey(Schema.Finite),
  discNumber: Schema.optionalKey(Schema.Finite),
  year: Schema.optionalKey(Schema.Finite),
  genre: Schema.optionalKey(Schema.String),
  durationMs: Schema.Finite,
  codec: Schema.String,
  lossless: Schema.Boolean,
  bitrate: Schema.optionalKey(Schema.Finite),
  sampleRate: Schema.optionalKey(Schema.Finite),
  bitDepth: Schema.optionalKey(Schema.Finite),
  /** The artwork the scan found for the file, embedded or beside it, as the server stores it. */
  artHash: Schema.optionalKey(Schema.String),
  /** The folder artwork file beside the file, as `path:size:mtime`, so replacing it rescans. */
  folderArt: Schema.optionalKey(Schema.String),
  /** Whether the file's tags mark it explicit, which a kid's explicit filter hides (D17). */
  explicit: Schema.Boolean,
  /** The version of the server's tag reader that read the file's tags and artists. */
  tagsReader: Schema.Int,
});

/** One audio file a scan read. */
export interface ScannedTrack extends Schema.Schema.Type<typeof ScannedTrack> {}

/** The lyrics a scan read again for a file whose audio did not change. */
export const ScannedLyrics = Schema.Struct({ path: Schema.String, ...lyricsFields });

/** The lyrics a scan read again. */
export interface ScannedLyrics extends Schema.Schema.Type<typeof ScannedLyrics> {}

/**
 * The longest folder artwork or lyric files fingerprint the core keeps as it is. A longer one is
 * kept as its leading part, `#`, and the hex SHA-256 of the whole (`music/fit.ts`), and `known`
 * answers it so; a scan compares its own fingerprints through the same bound.
 */
export const MUSIC_FINGERPRINT_MAX = 1024;

/**
 * A file the library knows, as a scan compares it with the disk: its fingerprint.
 * `folderArt` is null when the file had no folder artwork. Fingerprints come back within
 * `MUSIC_FINGERPRINT_MAX`.
 */
export const KnownTrack = Schema.Struct({
  path: Schema.String,
  size: Schema.Finite,
  mtimeMs: Schema.Finite,
  missing: Schema.Boolean,
  folderArt: Schema.NullOr(Schema.String),
  lyricsFiles: Schema.String,
  lyricsReader: Schema.Finite,
  /** The size of the file's own lyrics as stored, null when it has none. */
  lyricsBytes: Schema.NullOr(Schema.Finite),
  /**
   * The version of the server's tag reader that read the file's tags, 0 for a song the core
   * stored before it kept one, so a newer reader reads the file again.
   */
  tagsReader: Schema.Finite,
  durationMs: Schema.Finite,
  title: Schema.String,
  artist: Schema.String,
  album: Schema.String,
  /**
   * The artist its album files under, which a guest credit on the song does not change; the song's
   * own when `known` was not asked for credits.
   */
  albumArtist: Schema.String,
  /** The album's artists when its tags list them separately and `known` was asked, else empty. */
  albumArtists: Schema.Array(Schema.String),
});

/** A file the library knows. */
export interface KnownTrack extends Schema.Schema.Type<typeof KnownTrack> {}

/** The track a ticket names, as the server streams it (`music/tracks:resolve`). */
export const ResolvedTrack = Schema.Struct({
  trackId: Schema.String,
  libraryId: Schema.String,
  /** Absolute, inside one of `roots`. */
  path: Schema.String,
  /** The library's folders now. */
  roots: Schema.Array(Schema.String),
  size: Schema.Finite,
  mtimeMs: Schema.Finite,
  /** The scanner's short codec name (`flac`, `mp3`, ...), which picks what a transcode copies. */
  codec: Schema.String,
});

/** A track the server streams. */
export interface ResolvedTrack extends Schema.Schema.Type<typeof ResolvedTrack> {}

/** Which artwork slot on an artist: square/headshot `portrait` or wide hero `cover`. */
export const ArtistArtworkSlot = Schema.Literals(["portrait", "cover"]);

/** An artist artwork slot. */
export type ArtistArtworkSlot = typeof ArtistArtworkSlot.Type;

/** Where a stored artist artwork layer came from. Precedence is `manual > sidecar > remote`. */
export const ArtistArtworkSource = Schema.Literals(["manual", "sidecar", "remote"]);

/** An artist artwork source. */
export type ArtistArtworkSource = typeof ArtistArtworkSource.Type;

/** One sidecar image discovered beside an artist folder, with its ArtStore hash and fingerprint key. */
export const ArtistSidecarImage = Schema.Struct({
  hash: Schema.String,
  key: Schema.String,
});

/** One artist's local folder sidecar artwork state sent by the scanner. */
export const ArtistSidecarSync = Schema.Struct({
  artistKey: Schema.String,
  portrait: Schema.NullOr(ArtistSidecarImage),
  cover: Schema.NullOr(ArtistSidecarImage),
});

/** One artist's local folder sidecar artwork state. */
export interface ArtistSidecarSync extends Schema.Schema.Type<typeof ArtistSidecarSync> {}

/** One stored artist sidecar key returned to the scanner for change detection. */
export const KnownArtistSidecar = Schema.Struct({
  artistKey: Schema.String,
  slot: ArtistArtworkSlot,
  sidecarKey: Schema.String,
});

/** One stored artist sidecar key. */
export interface KnownArtistSidecar extends Schema.Schema.Type<typeof KnownArtistSidecar> {}

const RemoteImage = Schema.NullOr(Schema.Struct({ hash: Schema.String, provider: Schema.String }));

/** The remote images one lookup saved, by slot, null where it found none. */
export const ArtistArtworkFound = Schema.Struct({ portrait: RemoteImage, cover: RemoteImage });

/** The remote images one lookup saved. */
export interface ArtistArtworkFound extends Schema.Schema.Type<typeof ArtistArtworkFound> {}

/** Context handed to the media server worker when proceeding with a remote artist artwork lookup. */
export const ArtistArtworkTarget = Schema.Struct({
  artistId: ArtistId,
  artistName: Schema.String,
  albums: Schema.Array(Schema.String),
  tracks: Schema.Array(Schema.String),
  needsPortrait: Schema.Boolean,
  needsCover: Schema.Boolean,
  audioDbApiKey: Schema.NullOr(Schema.String),
  fanartApiKey: Schema.NullOr(Schema.String),
});

/** Context for a remote artist artwork lookup. */
export interface ArtistArtworkTarget extends Schema.Schema.Type<typeof ArtistArtworkTarget> {}
