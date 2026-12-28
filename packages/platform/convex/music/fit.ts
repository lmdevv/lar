import type { WithoutSystemFields } from "convex/server";
import { getConvexSize, getDocumentSize } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "../core/lib/secrets";
import { cut, uniqueWithin } from "../movies/bounds";
import type { musicTables } from "./schema";
import type { ArtistCredit, LocalLyricSet, LrclibLyricSet, LyricSet } from "./validators";

/**
 * The longest fields the music tables keep (ADR 0024), in UTF-16 code units. The music writer
 * applies them to every document it writes, so no document passes its bound in `DOCUMENT_BYTES`
 * and reads may reserve that bound for it (ADR 0005). Unlike movies, music has no long free text,
 * so each field has a fixed maximum and no document needs fitting as a whole. Display text over
 * its maximum is cut; a key or a fingerprint keeps its leading part and a hash of the whole
 * (`uniqueWithin`), so distinct values stay distinct and a rescan finds the row it wrote; an
 * artwork hash over its maximum is dropped, since a cut one would name other artwork.
 */
export const MUSIC_BOUNDS = {
  /** A track's title, artist, and album as shown, and an album's or artist's name. */
  name: 512,
  /** An artist's or album's key, which identifies it within its library across scans. */
  key: 512,
  /** A track's title key, which only orders tracks. */
  sortKey: 128,
  /** Folded text a search index matches. */
  searchText: 1024,
  /** A genre, a codec, or an album's format label. */
  label: 96,
  /** An artwork hash as the server stores it, 64 hex digits today. */
  artHash: 128,
  /** A file's folder artwork or lyric files as a scan fingerprints them. */
  fingerprint: 1024,
  /** A track's length in milliseconds, about 50 days: a million of them still sum safely. */
  durationMs: 2 ** 32,
  /** A playlist's name, in UTF-16 code units. */
  playlistName: 120,
  /** A playlist's description, in UTF-16 code units. */
  playlistDescription: 500,
  /** The playback id a play keeps, as `music.play.start` makes it. */
  playbackId: 64,
  /** The most artists one song or album credits; later ones are not linked. */
  credits: 10,
  /** The longest the names of a song's or an album's credits run together. */
  creditNames: 1024,
  /** Sidecar key fingerprint on an `artistArtwork` layer (`path:size:mtime`). */
  artistSidecarKey: 384,
  /** Optional provider API key stored in `artistArtworkSettings`. */
  providerApiKey: 256,
} as const;

/**
 * The most bytes, as Convex measures a document, each kind of music document is kept within by
 * the music writer. A track at its bound has a 4,096-byte path, every text at its maximum in
 * 3-byte characters, and its credits, about 24 KiB. A lyrics row keeps its leading lyric sets
 * within its bound.
 */
export const DOCUMENT_BYTES = {
  tracks: 28 * 1024,
  albums: 16 * 1024,
  artists: 8 * 1024,
  /** A genre's name and key: a 96-character label, and its lowercase form, at most twice as long. */
  genres: 1024,
  /** A credit string, its key, and the names it resolves to, which are parts of it. */
  artistCredits: 6 * 1024,
  /** Two keys: a part's and its credit string's. */
  creditParts: 4 * 1024,
  /** A credit string's key and a track. */
  creditTracks: 2 * 1024,
  /** A credit string as a manager typed it, and its key. */
  creditOverrides: 4 * 1024,
  localLyrics: 512 * 1024,
  /** LRCLIB's lyrics for a song, bounded like its own (#152). */
  lrclibLyrics: 512 * 1024,
  /** A name and a description at their maximums in 3-byte characters, and a few numbers. */
  playlists: 4 * 1024,
  /** Ids, numbers, and a tie: a person's rows hold no free text but a playback id. */
  small: 1024,
  /** A listening log row: a song's title, artist, and album at their maximums, and a playback id. */
  listens: 6 * 1024,
} as const;

/** Every music table's bound, typed over the schema's tables, so a table added without one fails. */
export const TABLE_BYTES = {
  artists: DOCUMENT_BYTES.artists,
  albums: DOCUMENT_BYTES.albums,
  tracks: DOCUMENT_BYTES.tracks,
  genres: DOCUMENT_BYTES.genres,
  artistCredits: DOCUMENT_BYTES.artistCredits,
  creditParts: DOCUMENT_BYTES.creditParts,
  creditTracks: DOCUMENT_BYTES.creditTracks,
  creditOverrides: DOCUMENT_BYTES.creditOverrides,
  trackArtists: DOCUMENT_BYTES.small,
  albumArtists: DOCUMENT_BYTES.small,
  localLyrics: DOCUMENT_BYTES.localLyrics,
  lrclibLyrics: DOCUMENT_BYTES.lrclibLyrics,
  lyricsSettings: DOCUMENT_BYTES.small,
  artistArtwork: 2 * 1024,
  artistArtworkLookups: 2 * 1024,
  artistArtworkSettings: 2 * 1024,
  playlists: DOCUMENT_BYTES.playlists,
  playlistItems: DOCUMENT_BYTES.small,
  likes: DOCUMENT_BYTES.small,
  plays: DOCUMENT_BYTES.small,
  trackPlays: DOCUMENT_BYTES.small,
  albumPlays: DOCUMENT_BYTES.small,
  artistPlays: DOCUMENT_BYTES.small,
  listens: DOCUMENT_BYTES.listens,
  /** Two 32 KiB data URLs and a 4 KiB HTTP URL plus the name and identifiers. */
  radioStations: 72 * 1024,
  radioFavorites: DOCUMENT_BYTES.small,
  radioRecentStations: DOCUMENT_BYTES.small,
  musicSleepTimers: DOCUMENT_BYTES.small,
  playQueues: DOCUMENT_BYTES.small,
  playQueueEntries: DOCUMENT_BYTES.small,
} as const satisfies { readonly [Table in keyof typeof musicTables]: number };

const name = (text: string): string => cut(text, MUSIC_BOUNDS.name);

const label = (text: string): string => cut(text, MUSIC_BOUNDS.label);

const searchable = (text: string): string => cut(text, MUSIC_BOUNDS.searchText);

/** A folder artwork or lyric files fingerprint as `tracks` keeps it, which a scan compares. */
export const fingerprint = (text: string): string => uniqueWithin(text, MUSIC_BOUNDS.fingerprint);

/** An artwork hash within its maximum, or null when there is none or it is over it. */
export const artHashWithin = (hash: string | null | undefined): string | null =>
  hash === null || hash === undefined || hash.length === 0 || hash.length > MUSIC_BOUNDS.artHash
    ? null
    : hash;

/**
 * A genre as people read it: its tag in Unicode NFC, which can lengthen it, trimmed, with single
 * spaces, and within the label maximum.
 */
export const genreNameOf = (tag: string): string =>
  label(tag.normalize("NFC").trim().replaceAll(/\s+/gu, " ")).trimEnd();

/**
 * What two genre tags share when they are one genre: the name lowercased, empty for a blank tag.
 * A combined tag such as "Rock/Pop" is one genre. Lowercasing can leave letters NFC joins, so it
 * ends in NFC again, and the key of a key is itself.
 */
export const genreKeyOf = (tag: string): string =>
  label(genreNameOf(tag).toLowerCase().normalize("NFC")).trimEnd();

/** An artist's or album's key for a name: trimmed, lowercased, and within the key maximum. */
export const keyOf = (text: string): string =>
  uniqueWithin(text.trim().toLowerCase(), MUSIC_BOUNDS.key);

/** A track's title key: trimmed, lowercased, and cut, since it only orders tracks. */
export const titleKeyOf = (text: string): string =>
  cut(text.trim().toLowerCase(), MUSIC_BOUNDS.sortKey);

type Fields<T extends keyof typeof musicTables> = WithoutSystemFields<Doc<T>>;

/** A track's text fields, which the writer keeps within their maximums. */
export type TrackText = Pick<
  Fields<"tracks">,
  | "title"
  | "titleKey"
  | "artistName"
  | "albumTitle"
  | "codec"
  | "searchText"
  | "lyricsFiles"
  | "artHash"
  | "folderArt"
  | "credits"
>;

/** A genre or a label within its maximum, or null for none. */
export const labelWithin = (text: string | null): string | null =>
  text === null ? null : label(text);

/** A folder artwork fingerprint within its maximum, or null for none. */
const folderArtWithin = (text: string | null): string | null =>
  text === null ? null : fingerprint(text);

/**
 * Names a song or an album credits within their maximums: each name cut to a name's maximum, at
 * most `MUSIC_BOUNDS.credits` of them, and the leading ones whose names run to at most `total`
 * together, `MUSIC_BOUNDS.creditNames` unless given.
 */
export const namesWithin = (
  names: ReadonlyArray<string>,
  total: number = MUSIC_BOUNDS.creditNames,
): ReadonlyArray<string> => {
  const kept: Array<string> = [];
  let length = 0;

  for (const whole of names.slice(0, MUSIC_BOUNDS.credits)) {
    const one = name(whole);

    length += one.length;

    if (length > total) break;

    kept.push(one);
  }

  return kept;
};

/** Credits within the maximums `namesWithin` keeps their names to. */
export const creditsWithin = (credits: ReadonlyArray<ArtistCredit>): Array<ArtistCredit> => {
  const names = namesWithin(credits.map((credit) => credit.name));

  return credits.slice(0, names.length).map((credit, index) => ({
    artistId: credit.artistId,
    name: names[index] ?? credit.name,
  }));
};

/** A track's fields within their maximums. Its path is a scan's to keep within 4,096 bytes. */
export const fitTrack = <Track extends TrackText>(track: Track): Track => {
  const fitted = {
    ...track,
    title: name(track.title),
    titleKey: cut(track.titleKey, MUSIC_BOUNDS.sortKey),
    artistName: name(track.artistName),
    albumTitle: name(track.albumTitle),
    codec: label(track.codec),
    searchText: searchable(track.searchText),
    lyricsFiles: fingerprint(track.lyricsFiles),
    artHash: artHashWithin(track.artHash),
    folderArt: folderArtWithin(track.folderArt),
  };

  if (track.credits !== undefined) fitted.credits = creditsWithin(track.credits);

  return fitted;
};

/** An album's fields within their maximums. */
export const fitAlbum = (album: Fields<"albums">): Fields<"albums"> => {
  const fitted = {
    ...album,
    title: name(album.title),
    artistName: name(album.artistName),
    key: uniqueWithin(album.key, MUSIC_BOUNDS.key),
    genre: labelWithin(album.genre),
    format: label(album.format),
    searchText: searchable(album.searchText),
    artHash: artHashWithin(album.artHash),
  };

  if (album.credits !== undefined) fitted.credits = creditsWithin(album.credits);

  if (album.artistKey !== undefined)
    fitted.artistKey = uniqueWithin(album.artistKey, MUSIC_BOUNDS.key);

  return fitted;
};

/** An artist's fields within their maximums. */
export const fitArtist = (artist: Fields<"artists">): Fields<"artists"> => {
  const fitted: Fields<"artists"> = {
    ...artist,
    name: name(artist.name),
    key: uniqueWithin(artist.key, MUSIC_BOUNDS.key),
    searchText: searchable(artist.searchText),
    artHash: artHashWithin(artist.artHash),
  };

  if (artist.portraitHash !== undefined) fitted.portraitHash = artHashWithin(artist.portraitHash);

  if (artist.coverHash !== undefined) fitted.coverHash = artHashWithin(artist.coverHash);

  return fitted;
};

/** A sidecar key within its `artistArtwork` maximum, keeping a hash of the whole past it. */
export const artistSidecarKeyWithin = (key: string): string =>
  uniqueWithin(key, MUSIC_BOUNDS.artistSidecarKey);

/** A provider API key trimmed and cut within its settings bound, or null when blank. */
export const providerApiKeyWithin = (key: string | null | undefined): string | null => {
  if (key === null || key === undefined) return null;

  const trimmed = key.trim();

  return trimmed.length === 0 ? null : cut(trimmed, MUSIC_BOUNDS.providerApiKey);
};

/** An `artistArtwork` layer's fields within their maximums. */
export const fitArtistArtwork = (layer: Fields<"artistArtwork">): Fields<"artistArtwork"> => {
  const artHash = artHashWithin(layer.artHash);

  if (artHash === null) throw new Error("Artist artwork hash is empty or past its maximum length");

  const fitted: Fields<"artistArtwork"> = { ...layer, artHash };

  if (layer.sidecarKey !== undefined) {
    fitted.sidecarKey = artistSidecarKeyWithin(layer.sidecarKey);
  }

  if (layer.provider !== undefined) {
    fitted.provider = label(layer.provider);
  }

  return fitted;
};

/**
 * A credit string's fields within their maximums: its text, and the names it resolves to, which
 * are parts of it and so run no longer together than a name.
 */
export const fitCredit = (credit: Fields<"artistCredits">): Fields<"artistCredits"> => ({
  ...credit,
  key: uniqueWithin(credit.key, MUSIC_BOUNDS.key),
  text: name(credit.text),
  artists: resolvedWithin(credit.artists).slice(),
});

/** Names a credit string resolves to, within the maximums `fitCredit` keeps them to. */
export const resolvedWithin = (artists: ReadonlyArray<string>): ReadonlyArray<string> =>
  namesWithin(artists, MUSIC_BOUNDS.name);

/** A name within a name's maximum. */
export const nameWithin = (text: string): string => name(text);

/** A key within a key's maximum, keeping a hash of the whole past it (`uniqueWithin`). */
export const keyWithin = (key: string): string => uniqueWithin(key, MUSIC_BOUNDS.key);

/** A playlist's name within its maximum. */
export const playlistNameWithin = (typed: string): string => cut(typed, MUSIC_BOUNDS.playlistName);

/** A playlist's description within its maximum, or null for none. */
export const descriptionWithin = (description: string | null): string | null =>
  description === null ? null : cut(description, MUSIC_BOUNDS.playlistDescription);

/** A play's playback id within its maximum, which `music.play.report` checks before it writes. */
export const fitPlay = (play: Fields<"plays">): Fields<"plays"> => ({
  ...play,
  playbackId: play.playbackId === null ? null : cut(play.playbackId, MUSIC_BOUNDS.playbackId),
});

/** A listening log row with its names and playback id within their maximums. */
export const fitListen = (listen: Fields<"listens">): Fields<"listens"> => ({
  ...listen,
  playbackId: listen.playbackId === null ? null : cut(listen.playbackId, MUSIC_BOUNDS.playbackId),
  title: name(listen.title),
  artist: name(listen.artist),
  album: name(listen.album),
});

/** Room a lyrics row's `trackId` and field names take beside its sets, in Convex's measure. */
const LYRICS_ROW_OVERHEAD = 128;

/**
 * Room an LRCLIB row's other fields take beside its sets: its track, its 64-digit revision, when
 * LRCLIB answered, the answer's status and record, and their names.
 */
const LRCLIB_ROW_OVERHEAD = 512;

const setsBytes = (sets: ReadonlyArray<LocalLyricSet>): number =>
  getDocumentSize({ sets: [...sets] }) + LYRICS_ROW_OVERHEAD;

/** The leading `sets` that fit in a row of `bound` bytes beside `overhead` bytes of other fields. */
const leadingSets = <Set extends LyricSet>(
  sets: ReadonlyArray<Set>,
  overhead: number,
  bound: number,
): ReadonlyArray<Set> => {
  let bytes = getDocumentSize({ sets: [] }) + overhead;

  for (const [index, set] of sets.entries()) {
    bytes += getConvexSize(set);

    if (bytes > bound) return sets.slice(0, index);
  }

  return sets;
};

/**
 * A file's lyric sets within the lyrics row's bound: the leading sets that fit, in the order the
 * server found them, so the main lyrics it found first stay. Lyrics are never refused for size.
 * Convex sizes an array as a fixed marker plus its elements, so each set adds its own size.
 */
export const fitLyrics = (sets: ReadonlyArray<LocalLyricSet>): ReadonlyArray<LocalLyricSet> =>
  leadingSets(sets, LYRICS_ROW_OVERHEAD, DOCUMENT_BYTES.localLyrics);

/**
 * LRCLIB's lyric sets for a song within its row's bound, as `fitLyrics` keeps a song's own: the
 * leading sets, so the set the server's reader put first stays.
 */
export const fitLrclibLyrics = (
  sets: ReadonlyArray<LrclibLyricSet>,
): ReadonlyArray<LrclibLyricSet> =>
  leadingSets(sets, LRCLIB_ROW_OVERHEAD, DOCUMENT_BYTES.lrclibLyrics);

type LyricOrigin = LocalLyricSet["origin"];

type LyricBody = LocalLyricSet["body"];

type LyricLine = Extract<LyricBody, { readonly lines: unknown }>["lines"][number];

type LyricWord = NonNullable<LyricLine["words"]>[number];

const sameList = <Item>(
  left: ReadonlyArray<Item>,
  right: ReadonlyArray<Item>,
  same: (one: Item, other: Item) => boolean,
): boolean =>
  left.length === right.length &&
  left.every((one, index) => {
    const other = right[index];

    return other !== undefined && same(one, other);
  });

/** Numbers as Convex stores them: `-0` is not `0`, and `NaN` is itself. */
const sameNumber = (one: number | null, other: number | null): boolean => Object.is(one, other);

const sameWord = (one: LyricWord, other: LyricWord): boolean =>
  one.text === other.text &&
  sameNumber(one.startMs, other.startMs) &&
  sameNumber(one.endMs, other.endMs);

const sameLine = (one: LyricLine, other: LyricLine): boolean =>
  one.text === other.text &&
  sameNumber(one.startMs, other.startMs) &&
  sameNumber(one.endMs, other.endMs) &&
  one.voice === other.voice &&
  (one.words === null || other.words === null
    ? one.words === other.words
    : sameList(one.words, other.words, sameWord));

const sameOrigin = (one: LyricOrigin, other: LyricOrigin): boolean =>
  "fileName" in one
    ? "fileName" in other && one.fileName === other.fileName && one.format === other.format
    : "tag" in other && one.tag === other.tag;

const sameBody = (one: LyricBody, other: LyricBody): boolean =>
  "text" in one
    ? "text" in other && one.text === other.text
    : "lines" in other && sameList(one.lines, other.lines, sameLine);

const sameSet = (one: LocalLyricSet, other: LocalLyricSet): boolean =>
  one.kind === other.kind &&
  one.lang === other.lang &&
  sameOrigin(one.origin, other.origin) &&
  sameBody(one.body, other.body);

/**
 * Whether two lists of lyric sets hold the same sets in the same order, field by field and in any
 * field order, as Convex hands back a stored object's fields in its own. It walks the sets' known
 * shape and stops at the first difference: Convex's generic `compareValues` took about 5 µs a set,
 * so a call rescanning dense lyrics ran out of its 1 s.
 */
export const sameLyrics = (
  one: ReadonlyArray<LocalLyricSet>,
  other: ReadonlyArray<LocalLyricSet>,
): boolean => sameList(one, other, sameSet);

const LANG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{1,8})*$/u;

const isMillis = (value: number): boolean => Number.isFinite(value) && value >= 0;

const timed = (item: { readonly startMs: number; readonly endMs: number | null }): boolean =>
  isMillis(item.startMs) && (item.endMs === null || isMillis(item.endMs));

const setProblem = (set: LyricSet): string | null => {
  if (set.lang !== null && !LANG.test(set.lang)) return `language ${set.lang} is not a BCP 47 tag`;

  if ("fileName" in set.origin && set.origin.fileName.length === 0) {
    return "a lyric file has no name";
  }

  if ("text" in set.body) return set.body.text.length === 0 ? "plain lyrics are empty" : null;

  if (set.body.lines.length === 0) return "synced lyrics have no lines";

  const line = set.body.lines.find(
    (one) =>
      !timed(one) || (one.words !== null && (one.words.length === 0 || !one.words.every(timed))),
  );

  return line === undefined ? null : `the line "${cut(line.text, 64)}" has a bad time or no words`;
};

/**
 * Checks lyric sets as the contracts' `LocalLyricSet` and `LrclibLyricSet` schemas do, past what
 * the validator checks: a language is a BCP 47 tag, a lyric file has a name, plain text and synced
 * lines are not empty, and every time is a finite number of milliseconds of at least 0.
 *
 * @throws Error on a set that breaks one, a defect in the server's lyrics reader, which checks
 * the same schema before it sends them.
 */
export const checkLyrics = (sets: ReadonlyArray<LyricSet>): void => {
  const problem = sets.map(setProblem).find((one) => one !== null) ?? null;

  if (problem !== null) throw new Error(`Lyrics are not lyric sets: ${problem}`);
};

/** What a track keeps about its own lyrics, for the sets the writer stores. */
export interface LyricsFields {
  readonly lyricsBytes: number | null;
  readonly lyricsHash: string | null;
  readonly lyricsSynced: boolean;
}

/**
 * The fields a track keeps about lyric sets, already fitted, which its row stores. The hash is Web
 * Crypto's: the synchronous one in `core/lib/sha256.ts` takes about 14 ms for a row of dense sets.
 */
export const lyricsFieldsOf = async (sets: ReadonlyArray<LocalLyricSet>): Promise<LyricsFields> =>
  sets.length === 0
    ? { lyricsBytes: null, lyricsHash: null, lyricsSynced: false }
    : {
        lyricsBytes: setsBytes(sets),
        lyricsHash: await sha256Hex(JSON.stringify(sets)),
        lyricsSynced: sets.some((set) => set.kind === "main" && "lines" in set.body),
      };
