import type { NamedTableInfo, QueryInitializer } from "convex/server";

import type { Handlers } from "../../commands/music/library";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { fail } from "../core/lib/errors";
import { reachOf } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { callBudget, plus, readBudget } from "../movies/reads";
import type { ReadBudget, Reads } from "../movies/reads";
import { ALBUM_FACTS, budgetedGates, walkMusicLibraries, walkedGates } from "./access";
import type { Gates, Walked } from "./access";
import { MUSIC_BOUNDS } from "./fit";
import { trackFacts } from "./items";
import {
  albumSongs,
  budgetedRows,
  genreAnyYear,
  genreNear,
  sameNameArtists,
  seededRandom,
  share,
  shuffled,
  songsCrediting,
  yearAlbums,
} from "./picking";
import type { Rows } from "./picking";
import { creditsOf, musicPresenter } from "./present";
import { getsOf, rowsOf } from "./reads";

/**
 * Mixes: up to 50 songs a person may play, picked by rules from their libraries and played like a
 * station. An artist's mix is about half the songs crediting the artist, then songs of the same
 * genre around the same years, then of the same years, as autoplay picks (`picking.ts`). A genre's
 * mix is songs of its albums across the person's libraries, and a decade's of albums from its ten
 * years, each spread over the years by starting points the day picks. Each reads the first
 * libraries, in the order the walk finds them, that hold anything it picks, so the day changes
 * which songs a mix picks and never which libraries it reads. The same person, mix, and day always
 * give the same songs in the same order (`seededRandom`).
 *
 * A day's sample can find too few songs: its starting points can land among albums the caller may
 * play none of, and its reads share the call's budget. What a mix Home offers opens with rests on
 * one read instead, the same in both calls. Each mix has a day-free read (`basePool`), made
 * through a reader of its own under one fixed allowance (`BASE_READS`), which covers every read it
 * can make at the writer's bounds (`fit.ts`), so none is refused and its songs depend only on the
 * data, the caller, and the mix. Home offers a mix only when that read finds `MIX_MIN_SONGS` songs
 * the caller may play, and skips the mix when its call cannot set the allowance aside.
 * `music.library.mix` sets the allowance aside right after its walk and finding the mix's artist,
 * which a fresh call always leaves room for, makes the same read, and adds its songs to a day whose
 * sample finds fewer. A mix Home offers opens with at least `MIX_MIN_SONGS` songs on every day
 * while the data and permissions stay as they were.
 */

/** Songs a mix holds at most. */
export const MIX_SONGS = 50;

/** The fewest songs a mix must be able to hold for Home to offer it. */
export const MIX_MIN_SONGS = 15;

/** Songs a mix chooses its 50 from at most: three times as many, so the caps can hold. */
const MIX_POOL = 3 * MIX_SONGS;

/**
 * The artist's own songs an artist's mix holds while other songs fill the rest: about half of it.
 * When the others run short, more of the artist's own complete the mix up to `MIX_SONGS`.
 */
const OWN_SONGS = MIX_SONGS / 2;

/**
 * Songs of one album a genre or decade mix, or an artist's mix's other songs, hold at most while
 * its pool has others. An artist's own songs in their mix are spread over their albums instead
 * (`albumsInTurn`).
 */
const ALBUM_CAP = 3;

/**
 * Songs of one artist a genre or decade mix, or an artist's mix's other songs, hold at most while
 * its pool has others. The artist an artist's mix is of holds `OWN_SONGS`, and more when the
 * others run short.
 */
const ARTIST_CAP = 6;

/** Artists sharing the mix artist's name across libraries whose songs it reads. */
const ARTIST_ENTRIES = 12;

/** Songs read across those artists. */
const ARTIST_SONGS_READ = 100;

/**
 * Albums one fill step reads at most, and albums with a song the caller may play a day's sample of
 * a genre or decade keeps at most, across libraries.
 */
const MIX_ALBUMS = 30;

/**
 * Albums a day's sample of a genre or decade reads in each library for each it may keep, so albums
 * the caller may play none of leave their places to others.
 */
const READ_PER_KEPT = 2;

/** Songs read from each album. */
const SONGS_PER_ALBUM = 10;

/** Albums whose songs one read reserves at once, so their worst case stays a small part of a call. */
const ALBUMS_AT_ONCE = 6;

/** Libraries holding what a mix picks that it reads albums from at most. */
const MIX_LIBRARIES = 24;

/** Libraries a day-free read looks for albums in at most, in the walk's order, for each range. */
const BASE_LIBRARIES = 2 * MIX_LIBRARIES;

/** Albums a day-free read reads at most. */
const BASE_ALBUMS = 60;

/** Songs a day-free read reads at most, the artist's own and others alike. */
const BASE_SONGS = 80;

/** The artist's own songs an artist's day-free read reads at most, across their entries. */
const BASE_OWN_SONGS = 30;

/**
 * What a day-free read may read, the allowance Home and `music.library.mix` alike make it under:
 * every read it can make, each at the writer's bound for its table (`fit.ts`). An artist's reads
 * the most: their entries, their songs' credits and songs, the album its fill starts from, and
 * two ranges of albums, each looked for in up to `BASE_LIBRARIES` libraries. A genre's or
 * decade's reads one range of albums and their songs, a part of the same. Each read reserves no
 * more than its read leaves of these, so the allowance never refuses one: 3,342 KiB, 183
 * documents, and 212 index ranges, a small part of what a call may read (`CALL_READS`).
 */
const BASE_READS: Reads = [
  rowsOf("artists", ARTIST_ENTRIES),
  rowsOf("trackArtists", BASE_OWN_SONGS, ARTIST_ENTRIES),
  rowsOf("tracks", BASE_SONGS, BASE_OWN_SONGS + ARTIST_ENTRIES + BASE_ALBUMS),
  getsOf("albums", 1),
  rowsOf("albums", BASE_ALBUMS, 2 * BASE_LIBRARIES),
].reduce(plus);

/** Starting points a genre's or decade's albums are read from in each library. */
const PIVOTS = 4;

/** Years either side of an artist's album that count as the same time. */
const YEAR_RANGE = 2;

/** Years in a decade. */
const DECADE_YEARS = 10;

/** A day as a client sends it, YYYY-MM-DD. */
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

/** A decade's key: its first year, four digits. */
const DECADE = /^\d{4}$/u;

/** Where the years a decade's key can name end: the first year past them. */
const YEARS_END = 10_000;

/**
 * Decades `music.library.decades` checks at most, newest first: four centuries of them, so a
 * library with a stray tag in every decade still ends the call early.
 */
const DECADES_CHECKED = 40;

/** What a mix picks songs like: an artist's, a genre's, or a decade's. */
export type MixTarget =
  | { readonly kind: "artist"; readonly artist: Doc<"artists"> }
  | { readonly kind: "genre"; readonly genre: string }
  | { readonly kind: "decade"; readonly from: number };

/** A genre's or a decade's mix, which its key names whole. */
type KeyedTarget = Exclude<MixTarget, { readonly kind: "artist" }>;

/**
 * What a call that reads mixes holds: its database, the caller's reach, the walk of their music
 * libraries it made first, and its read budget.
 */
export interface MixCall {
  readonly db: DatabaseReader;
  readonly reach: Reach;
  readonly walked: Walked;
  readonly budget: ReadBudget;
}

/**
 * What a command that reads mixes starts from: `caller`'s walk, which reads at most a quarter of
 * the call's budget. Each starts the same, so each finds the same libraries.
 */
const mixCall = async (db: DatabaseReader, caller: Caller): Promise<MixCall> => {
  const reach = await reachOf(db, caller);
  const budget = callBudget(reach);

  return { db, reach, walked: await walkMusicLibraries(db, reach, budget.part(0.25)), budget };
};

/** What picking a mix reads through and decides songs by. */
interface MixReader {
  readonly rows: Rows;
  /** Whether the caller may play a song: on disk, in a library they play, past a kid's filter. */
  readonly playable: (track: Doc<"tracks">) => Promise<boolean>;
  /** Whether the caller sees a library's artists and albums. */
  readonly sees: (libraryId: Id<"libraries">) => Promise<boolean>;
  /** The caller's music libraries, which the genre, decade, and fill steps read albums from. */
  readonly libraries: ReadonlyArray<Id<"libraries">>;
}

/** The songs a mix chooses from, each the caller may play: the artist's own, then the others. */
interface Pool {
  readonly own: ReadonlyArray<Doc<"tracks">>;
  readonly others: ReadonlyArray<Doc<"tracks">>;
}

const NO_SONGS: Pool = { own: [], others: [] };

/**
 * A reader for `call`'s caller that reads rows through `rows`, and decides libraries at the levels
 * the call's walk read, a library past a walk that stopped short through `beyond` (null for none).
 */
const readerOf = (
  call: MixCall,
  rows: Rows,
  beyond: { readonly play: Gates; readonly view: Gates } | null,
): MixReader => {
  const { principal } = call.reach;
  const plays = walkedGates(call.walked, principal, "play", beyond?.play ?? null);
  const views = walkedGates(call.walked, principal, "view", beyond?.view ?? null);

  return {
    rows,
    playable: async (track) =>
      !track.missing && (await plays(track.libraryId))?.admits(trackFacts(track)) === true,
    sees: async (libraryId) => (await views(libraryId))?.admits(ALBUM_FACTS) === true,
    libraries: call.walked.gates.map((gate) => gate.library._id),
  };
};

/**
 * The reader of a mix's day: its reads charge the call's budget, and a library past a walk that
 * stopped short is decided by reading its grants, as the call's budget pays for them.
 */
const dayReader = (call: MixCall): MixReader =>
  readerOf(call, budgetedRows(call.db, call.budget), {
    play: budgetedGates(call.db, call.reach, "play", call.budget),
    view: budgetedGates(call.db, call.reach, "view", call.budget),
  });

/**
 * A mix's title: `<Artist> mix`, `<Genre> mix`, or `90s mix`. The decades from year 20 to 99 keep
 * their key's four digits (`0090s mix`), so none reads as one of the 1900s.
 */
export const mixTitle = (target: MixTarget): string => {
  switch (target.kind) {
    case "artist":
      return `${target.artist.name} mix`;

    case "genre":
      return `${target.genre} mix`;

    case "decade":
      if (target.from >= 20 && target.from < 100) return `${mixKey(target)}s mix`;

      return target.from >= 1920 && target.from < 2000
        ? `${target.from - 1900}s mix`
        : `${target.from}s mix`;

    default: {
      const exhaustive: never = target;

      return exhaustive;
    }
  }
};

/** The key that names a mix of `target` to `music.library.mix`. */
export const mixKey = (target: MixTarget): string => {
  switch (target.kind) {
    case "artist":
      return target.artist._id;

    case "genre":
      return target.genre;

    case "decade":
      return String(target.from).padStart(4, "0");

    default: {
      const exhaustive: never = target;

      return exhaustive;
    }
  }
};

/** The first year of the decade `year` is in. */
const decadeOf = (year: number): number => Math.floor(year / DECADE_YEARS) * DECADE_YEARS;

/**
 * The genre or decade mix `key` names to `music.library.mix`, or null when it names none: a genre
 * by a tag that is not blank and fits `MUSIC_BOUNDS.label`, a decade by its first year in four
 * digits (`0990`).
 */
export const keyedTarget = (kind: KeyedTarget["kind"], key: string): KeyedTarget | null => {
  switch (kind) {
    case "genre":
      return key.trim().length === 0 || key.length > MUSIC_BOUNDS.label
        ? null
        : { kind, genre: key };

    case "decade":
      return DECADE.test(key) && Number(key) % DECADE_YEARS === 0
        ? { kind, from: Number(key) }
        : null;

    default: {
      const exhaustive: never = kind;

      return exhaustive;
    }
  }
};

/**
 * The genre or decade mix Home counts an album toward: the mix the key of its genre or of its
 * year's decade names (`keyedTarget`), so it is the mix that key opens. Null when the album has no
 * genre or year, or the key names no mix.
 */
export const albumMix = (
  kind: KeyedTarget["kind"],
  album: Pick<Doc<"albums">, "genre" | "year">,
): KeyedTarget | null => {
  switch (kind) {
    case "genre":
      return album.genre === null ? null : keyedTarget(kind, album.genre);

    case "decade":
      return album.year === null
        ? null
        : keyedTarget(kind, mixKey({ kind, from: decadeOf(album.year) }));

    default: {
      const exhaustive: never = kind;

      return exhaustive;
    }
  }
};

const unique = <Row extends { readonly _id: string }>(
  rows: ReadonlyArray<Row>,
): ReadonlyArray<Row> => [...new Map(rows.map((row) => [row._id, row])).values()];

/**
 * The songs of `tracks` the caller may play that `taken` does not hold and `except` does not
 * leave out, in order; each one kept joins `taken`.
 */
const keep = async (
  reader: MixReader,
  tracks: ReadonlyArray<Doc<"tracks">>,
  taken: Set<Id<"tracks">>,
  except: (track: Doc<"tracks">) => boolean,
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const fresh = tracks.filter((track) => !taken.has(track._id) && !except(track));
  const allowed = await Promise.all(fresh.map(async (track) => reader.playable(track)));

  return fresh.filter((track, index) => {
    if (allowed[index] !== true || taken.has(track._id)) return false;

    taken.add(track._id);

    return true;
  });
};

/**
 * The songs of `albums` the caller may play, a few albums at a time, until `want` are found or
 * the albums run out.
 */
const songsOf = async (
  reader: MixReader,
  albums: ReadonlyArray<Doc<"albums">>,
  want: number,
  taken: Set<Id<"tracks">>,
  except: (track: Doc<"tracks">) => boolean,
  found: ReadonlyArray<Doc<"tracks">> = [],
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  if (albums.length === 0 || found.length >= want) return found;

  const read = await albumSongs(reader.rows, albums.slice(0, ALBUMS_AT_ONCE), SONGS_PER_ALBUM);
  const kept = await keep(reader, read, taken, except);

  return songsOf(reader, albums.slice(ALBUMS_AT_ONCE), want, taken, except, [...found, ...kept]);
};

/**
 * The songs the caller may play of the first `count` of `albums`, in order, that hold any: an album
 * holding none leaves its place to the next. Reads up to `ALBUMS_AT_ONCE` albums' songs at a time,
 * and no more albums once it has `count`.
 */
const playableAlbums = async (
  reader: MixReader,
  albums: ReadonlyArray<Doc<"albums">>,
  count: number,
  found: ReadonlyArray<ReadonlyArray<Doc<"tracks">>> = [],
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const next = albums.slice(0, Math.min(ALBUMS_AT_ONCE, count - found.length));

  if (next.length === 0) return found.flat();

  const read = await albumSongs(reader.rows, next, SONGS_PER_ALBUM);
  const kept = await keep(reader, read, new Set(), () => false);

  const held = next.flatMap((album) => {
    const songs = kept.filter((track) => track.albumId === album._id);

    return songs.length === 0 ? [] : [songs];
  });

  return playableAlbums(reader, albums.slice(next.length), count, [...found, ...held]);
};

/** A random point among ties (`crypto.randomUUID()` strings), to start a year's albums from. */
const tieFrom = (random: () => number): string =>
  Math.floor(random() * 2 ** 32)
    .toString(16)
    .padStart(8, "0");

/** Up to `count` albums of one year from the tie `tie` on, then of later years to the span's end. */
type FromPoint = (
  year: number,
  tie: string,
  count: number,
) => Promise<ReadonlyArray<Doc<"albums">>>;

/** The years a genre's or decade's albums are read over, first and last included. */
interface Span {
  readonly from: number;
  readonly to: number;
}

/** Up to `count` of the first albums a library holds of a genre or decade, in index order. */
type FromStart = (count: number) => Promise<ReadonlyArray<Doc<"albums">>>;

/**
 * Up to `count` albums from `PIVOTS` starting points spread over the years `from` to `to`, and
 * from a random point among albums with no year when `undated` reads them, topped up by
 * `fromStart` when the points found fewer, as they do when their reads overlap; so a library of up
 * to `count` albums of it gives every one. It draws every starting point before it reads, so the
 * same `random` always reads the same albums.
 */
const spread = async (
  random: () => number,
  span: Span,
  count: number,
  read: { readonly fromPoint: FromPoint; readonly fromStart: FromStart },
  undated: ((tie: string, count: number) => Promise<ReadonlyArray<Doc<"albums">>>) | null,
): Promise<ReadonlyArray<Doc<"albums">>> => {
  const each = Math.ceil(count / (PIVOTS + (undated === null ? 0 : 1)));

  const points = Array.from({ length: PIVOTS }, () => ({
    year: span.from + Math.floor(random() * (span.to - span.from + 1)),
    tie: tieFrom(random),
  }));

  const undatedTie = tieFrom(random);

  const found = await Promise.all([
    ...points.map(async ({ year, tie }) => read.fromPoint(year, tie, each)),
    undated === null ? [] : undated(undatedTie, each),
  ]);

  const pointed = unique(found.flat());

  if (pointed.length >= count) return pointed.slice(0, count);

  return unique([...pointed, ...(await read.fromStart(count))]).slice(0, count);
};

/** A genre's albums in one library from a point, as `FromPoint` reads them over `span`. */
const genreFrom =
  (rows: Rows, libraryId: Id<"libraries">, genre: string, span: Span): FromPoint =>
  async (year, tie, count) => {
    const same = await rows.take(
      "albums",
      (q) =>
        q.withIndex("by_library_genre", (index) =>
          index.eq("libraryId", libraryId).eq("genre", genre).eq("year", year).gte("tie", tie),
        ),
      count,
    );

    if (same.length >= count) return same;

    const later = await rows.take(
      "albums",
      (q) =>
        q.withIndex("by_library_genre", (index) =>
          index.eq("libraryId", libraryId).eq("genre", genre).gt("year", year).lte("year", span.to),
        ),
      count - same.length,
    );

    return [...same, ...later];
  };

/**
 * Up to `count` albums of a genre in one library: every one, dated or not, when it holds no more,
 * else read from points spread over its years and among its albums with no year.
 */
const genreLibraryAlbums = async (
  reader: MixReader,
  random: () => number,
  libraryId: Id<"libraries">,
  genre: string,
  count: number,
): Promise<ReadonlyArray<Doc<"albums">>> => {
  const { rows } = reader;

  const opening = await genreAnyYear(rows, libraryId, genre, count + 1);

  if (opening.length <= count) return opening;

  const dated = (q: QueryInitializer<NamedTableInfo<DataModel, "albums">>) =>
    q.withIndex("by_library_genre", (index) =>
      index.eq("libraryId", libraryId).eq("genre", genre).gte("year", Number.NEGATIVE_INFINITY),
    );

  const [first, last, undated] = await Promise.all([
    rows.take("albums", dated, 1),
    rows.take("albums", (q) => dated(q).order("desc"), 1),
    rows.take(
      "albums",
      (q) =>
        q.withIndex("by_library_genre", (index) =>
          index.eq("libraryId", libraryId).eq("genre", genre).eq("year", null),
        ),
      1,
    ),
  ]);

  const from = first[0]?.year ?? null;
  const to = last[0]?.year ?? null;

  const undatedFrom =
    undated.length === 0
      ? null
      : async (tie: string, each: number) => {
          const later = await rows.take(
            "albums",
            (q) =>
              q.withIndex("by_library_genre", (index) =>
                index
                  .eq("libraryId", libraryId)
                  .eq("genre", genre)
                  .eq("year", null)
                  .gte("tie", tie),
              ),
            each,
          );

          if (later.length >= each) return later;

          const earlier = await rows.take(
            "albums",
            (q) =>
              q.withIndex("by_library_genre", (index) =>
                index.eq("libraryId", libraryId).eq("genre", genre).eq("year", null).lt("tie", tie),
              ),
            each - later.length,
          );

          return [...later, ...earlier];
        };

  if (from === null || to === null) {
    return undatedFrom === null ? [] : undatedFrom(tieFrom(random), count);
  }

  const span = { from, to };

  return spread(
    random,
    span,
    count,
    { fromPoint: genreFrom(rows, libraryId, genre, span), fromStart: async () => opening },
    undatedFrom,
  );
};

/** A decade's albums in one library from a point, as `FromPoint` reads them over `span`. */
const decadeFrom =
  (rows: Rows, libraryId: Id<"libraries">, span: Span): FromPoint =>
  async (year, tie, count) => {
    const same = await rows.take(
      "albums",
      (q) =>
        q.withIndex("by_library_year", (index) =>
          index.eq("libraryId", libraryId).eq("year", year).gte("tie", tie),
        ),
      count,
    );

    if (same.length >= count) return same;

    const later = await rows.take(
      "albums",
      (q) =>
        q.withIndex("by_library_year", (index) =>
          index.eq("libraryId", libraryId).gt("year", year).lte("year", span.to),
        ),
      count - same.length,
    );

    return [...same, ...later];
  };

/** Whether a library holds anything a mix picks from. */
type Holds = (libraryId: Id<"libraries">) => Promise<boolean>;

/** Whether a library holds an album of `genre`. */
const holdsGenre =
  (rows: Rows, genre: string): Holds =>
  async (libraryId) =>
    (await genreAnyYear(rows, libraryId, genre, 1)).length > 0;

/** Whether a library holds an album from the years `from` to `to`. */
const holdsYears =
  (rows: Rows, from: number, to: number): Holds =>
  async (libraryId) =>
    (await yearAlbums(rows, libraryId, from, to, 1)).length > 0;

/**
 * The first `most` of `libraries`, in their order, that `holds` finds anything in: checked as many
 * at a time as are still wanted, so it reads no further than the last one it keeps.
 */
const holdingLibraries = async (
  libraries: ReadonlyArray<Id<"libraries">>,
  holds: Holds,
  most: number,
  found: ReadonlyArray<Id<"libraries">> = [],
): Promise<ReadonlyArray<Id<"libraries">>> => {
  if (libraries.length === 0 || found.length >= most) return found;

  const next = libraries.slice(0, most - found.length);
  const held = await Promise.all(next.map(async (libraryId) => holds(libraryId)));

  return holdingLibraries(libraries.slice(next.length), holds, most, [
    ...found,
    ...next.filter((_, index) => held[index] === true),
  ]);
};

/** How a genre's or decade's mix finds its albums in each library. */
interface MixRange {
  /** Whether a library holds any of its albums. */
  readonly holds: Holds;
  /** Up to `count` of a library's albums of it, from starting points `random` draws. */
  readonly sample: (
    libraryId: Id<"libraries">,
    count: number,
    random: () => number,
  ) => Promise<ReadonlyArray<Doc<"albums">>>;
  /** Up to `count` of a library's first albums of it, in index order. */
  readonly fromStart: (
    libraryId: Id<"libraries">,
    count: number,
  ) => Promise<ReadonlyArray<Doc<"albums">>>;
}

/** A genre's albums, as its mix finds them. */
const genreRange = (reader: MixReader, genre: string): MixRange => ({
  holds: holdsGenre(reader.rows, genre),
  sample: async (libraryId, count, random) =>
    genreLibraryAlbums(reader, random, libraryId, genre, count),
  fromStart: async (libraryId, count) => genreAnyYear(reader.rows, libraryId, genre, count),
});

/**
 * A decade's albums, from its first year to its last, as its mix finds them. Its first albums are
 * read from its first year on, so a library with enough of them there never reads the other nine.
 */
const decadeRange = (reader: MixReader, from: number): MixRange => {
  const span = { from, to: from + DECADE_YEARS - 1 };

  const fromStart = async (libraryId: Id<"libraries">, count: number) =>
    decadeFrom(reader.rows, libraryId, span)(span.from, "", count);

  return {
    holds: holdsYears(reader.rows, span.from, span.to),
    sample: async (libraryId, count, random) =>
      spread(
        random,
        span,
        count,
        {
          fromPoint: decadeFrom(reader.rows, libraryId, span),
          fromStart: async (most) => fromStart(libraryId, most),
        },
        null,
      ),
    fromStart,
  };
};

/**
 * The first `MIX_LIBRARIES` of the caller's libraries, in the order the walk found them, that hold
 * any of `range`.
 */
const holdingRange = async (
  reader: MixReader,
  range: MixRange,
): Promise<ReadonlyArray<Id<"libraries">>> =>
  holdingLibraries(reader.libraries, range.holds, MIX_LIBRARIES);

/**
 * A day's sample of a genre or decade: `MIX_ALBUMS` shared among the libraries holding it, each
 * library keeping its share of albums with a song the caller may play from `READ_PER_KEPT` times as
 * many it samples, in an order its source draws, then up to `want` of their songs. Each library's
 * read draws from a source of its own, seeded from `random` before any read, so reads that finish
 * in any order draw the same.
 */
const sampledPool = async (
  reader: MixReader,
  random: () => number,
  range: MixRange,
  want: number,
): Promise<Pool> => {
  const holding = await holdingRange(reader, range);
  const each = share(MIX_ALBUMS, holding.length);

  const reads = holding.map((libraryId) => ({
    libraryId,
    own: seededRandom(String(random())),
  }));

  const found = await Promise.all(
    reads.map(async ({ libraryId, own }) => {
      const sampled = await range.sample(libraryId, READ_PER_KEPT * each, own);

      return playableAlbums(reader, shuffled(sampled, own), each);
    }),
  );

  return { own: [], others: shuffled(found.flat(), random).slice(0, want) };
};

/** Up to `count` of a library's first albums of a range, in index order. */
type FirstAlbums = (
  libraryId: Id<"libraries">,
  count: number,
) => Promise<ReadonlyArray<Doc<"albums">>>;

/** What a day-free read may still read: songs and albums, each counted as read. */
interface Room {
  readonly songs: number;
  readonly albums: number;
}

/**
 * Up to `most` albums of a range: the first of `libraries` gives its first `most`, then each next
 * library its first of those still wanted. Reads one library at a time, each asking for no more
 * albums than are still wanted.
 */
const albumsInOrder = async (
  first: FirstAlbums,
  libraries: ReadonlyArray<Id<"libraries">>,
  most: number,
  found: ReadonlyArray<Doc<"albums">> = [],
): Promise<ReadonlyArray<Doc<"albums">>> => {
  const [next, ...rest] = libraries;

  if (next === undefined || found.length >= most) return found;

  const albums = await first(next, most - found.length);

  return albumsInOrder(first, rest, most, [...found, ...albums]);
};

/**
 * The songs the caller may play of `albums`, in order, that `taken` does not hold and `except` does
 * not leave out, until `want` of them or until `room` songs are read: up to `SONGS_PER_ALBUM` of
 * each album, `ALBUMS_AT_ONCE` albums at a time, each time asking for no more songs than `room` has
 * left. Answers the songs and how many it read.
 */
const songsWithin = async (
  reader: MixReader,
  albums: ReadonlyArray<Doc<"albums">>,
  want: number,
  room: number,
  taken: Set<Id<"tracks">>,
  except: (track: Doc<"tracks">) => boolean,
  found: { readonly songs: ReadonlyArray<Doc<"tracks">>; readonly read: number } = {
    songs: [],
    read: 0,
  },
): Promise<{ readonly songs: ReadonlyArray<Doc<"tracks">>; readonly read: number }> => {
  const left = room - found.read;

  const next = albums.slice(0, ALBUMS_AT_ONCE).flatMap((album, index) => {
    const count = Math.min(SONGS_PER_ALBUM, left - index * SONGS_PER_ALBUM);

    return count > 0 ? [{ album, count }] : [];
  });

  if (found.songs.length >= want || next.length === 0) return found;

  const read = await Promise.all(
    next.map(async ({ album, count }) => albumSongs(reader.rows, [album], count)),
  );

  const kept = await keep(reader, read.flat(), taken, except);

  return songsWithin(reader, albums.slice(next.length), want, room, taken, except, {
    songs: [...found.songs, ...kept],
    read: found.read + read.flat().length,
  });
};

/**
 * Up to `want` songs the caller may play from a range's first albums, as `albumsInOrder` finds them
 * in the first `BASE_LIBRARIES` of `libraries`, within `room`; and the room left.
 */
const firstSongs = async (
  reader: MixReader,
  first: FirstAlbums,
  libraries: ReadonlyArray<Id<"libraries">>,
  want: number,
  room: Room,
  taken: Set<Id<"tracks">>,
  except: (track: Doc<"tracks">) => boolean,
): Promise<{ readonly songs: ReadonlyArray<Doc<"tracks">>; readonly room: Room }> => {
  const albums = await albumsInOrder(first, libraries.slice(0, BASE_LIBRARIES), room.albums);
  const { songs, read } = await songsWithin(reader, albums, want, room.songs, taken, except);

  return { songs, room: { songs: room.songs - read, albums: room.albums - albums.length } };
};

/** The room a day-free read starts with. */
const BASE_ROOM: Room = { songs: BASE_SONGS, albums: BASE_ALBUMS };

/**
 * The day-free read of a genre or decade: the first `BASE_ALBUMS` of its albums, library by
 * library in the walk's order, and their songs until `MIX_MIN_SONGS` the caller may play.
 */
const rangeBase = async (reader: MixReader, range: MixRange): Promise<Pool> => {
  const { songs } = await firstSongs(
    reader,
    range.fromStart,
    reader.libraries,
    MIX_MIN_SONGS,
    BASE_ROOM,
    new Set(),
    () => false,
  );

  return { own: [], others: songs };
};

/** The album most of `tracks` are on, the first of them on a tie; null for no tracks. */
const mostCommonAlbum = (tracks: ReadonlyArray<Doc<"tracks">>): Id<"albums"> | null => {
  const counts = new Map<Id<"albums">, number>();

  for (const track of tracks) counts.set(track.albumId, (counts.get(track.albumId) ?? 0) + 1);

  return (
    [...counts.entries()].reduce<readonly [Id<"albums">, number] | null>(
      (best, entry) => (best === null || entry[1] > best[1] ? entry : best),
      null,
    )?.[0] ?? null
  );
};

/**
 * `tracks` album by album in turn, each album's in their order, the albums in the order of their
 * first songs: any first songs of it hold as many of each album as one another, give or take one,
 * while each album has songs left.
 */
const albumsInTurn = (tracks: ReadonlyArray<Doc<"tracks">>): ReadonlyArray<Doc<"tracks">> => {
  const byAlbum = new Map<Id<"albums">, ReadonlyArray<Doc<"tracks">>>();

  for (const track of tracks) {
    byAlbum.set(track.albumId, [...(byAlbum.get(track.albumId) ?? []), track]);
  }

  const albums = [...byAlbum.values()];
  const rounds = Math.max(0, ...albums.map((songs) => songs.length));

  return Array.from({ length: rounds }, (_, round) =>
    albums.flatMap((songs) => songs.slice(round, round + 1)),
  ).flat();
};

/**
 * Up to `MIX_ALBUMS` albums for one fill step, read by `read`: half from `home`, the library of
 * the artist's album the step starts from, the rest shared by the first other libraries `holds`
 * finds any in, as autoplay shares its steps; all from `home` when no other holds any.
 */
const fillAlbums = async (
  reader: MixReader,
  home: Id<"libraries">,
  holds: Holds,
  read: (libraryId: Id<"libraries">, count: number) => Promise<ReadonlyArray<Doc<"albums">>>,
): Promise<ReadonlyArray<Doc<"albums">>> => {
  const others = await holdingLibraries(
    reader.libraries.filter((libraryId) => libraryId !== home),
    holds,
    MIX_LIBRARIES - 1,
  );

  const half = MIX_ALBUMS / 2;

  const found = await Promise.all([
    read(home, others.length === 0 ? MIX_ALBUMS : half),
    ...others.map(async (libraryId) => read(libraryId, share(half, others.length))),
  ]);

  return unique(found.flat());
};

/** An artist's songs the caller may play, and what an artist's mix fills the rest of it from. */
interface OwnSongs {
  /** The artist's songs the caller may play, album by album in turn in the order `random` draws. */
  readonly own: ReadonlyArray<Doc<"tracks">>;
  /** The songs it read, which the fill leaves out. */
  readonly taken: Set<Id<"tracks">>;
  /** How many songs it read. */
  readonly read: number;
  /** Whether a song credits the artist under any of the entries it read. */
  readonly byArtist: (track: Doc<"tracks">) => boolean;
  /** The album most of `own` are on, which the fill starts from; null when it holds none. */
  readonly seed: Id<"albums"> | null;
}

/**
 * Up to `total` songs crediting `artist` or an artist of the same name in a library the caller
 * sees, `ARTIST_ENTRIES` entries read, shared among those the caller sees, so artists of the same
 * name in libraries they do not see take none of `total`. The caller sees `artist` itself.
 */
const ownSongs = async (
  reader: MixReader,
  random: () => number,
  artist: Doc<"artists">,
  total: number,
): Promise<OwnSongs> => {
  const named = await sameNameArtists(reader.rows, artist, ARTIST_ENTRIES);

  const seen = await Promise.all(
    named.map(async (entry) => entry._id === artist._id || reader.sees(entry.libraryId)),
  );

  const entries = named.filter((_, index) => seen[index] === true);
  const entryIds = new Set(entries.map((entry) => entry._id));
  const taken = new Set<Id<"tracks">>();
  const read = await songsCrediting(reader.rows, entries, total);
  const playable = await keep(reader, read, taken, () => false);

  return {
    own: albumsInTurn(shuffled(playable, random)),
    taken,
    read: read.length,
    byArtist: (track) => creditsOf(track).some((credit) => entryIds.has(credit.artistId)),
    // The fill starts from an album of the songs the caller may play, never from one they cannot.
    seed: mostCommonAlbum(playable),
  };
};

/** What an artist's day-free read fills from, and how many songs it still wants. */
interface Fill {
  readonly reader: MixReader;
  readonly libraries: ReadonlyArray<Id<"libraries">>;
  readonly want: number;
  readonly taken: Set<Id<"tracks">>;
  readonly except: (track: Doc<"tracks">) => boolean;
}

/**
 * Up to `fill.want` songs from the first albums of each of `steps` in turn, each step's shuffled
 * by `random`, within `room`.
 */
const filledFrom = async (
  fill: Fill,
  steps: ReadonlyArray<FirstAlbums>,
  random: () => number,
  room: Room,
  found: ReadonlyArray<Doc<"tracks">> = [],
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const [step, ...rest] = steps;

  if (step === undefined || found.length >= fill.want) return found;

  const { reader, libraries, want, taken, except } = fill;
  const next = await firstSongs(reader, step, libraries, want - found.length, room, taken, except);

  return filledFrom(fill, rest, random, next.room, [...found, ...shuffled(next.songs, random)]);
};

/**
 * The day-free read of an artist: up to `BASE_OWN_SONGS` of the songs crediting them, then songs
 * of other artists from the first albums of the genre of the album most of theirs are on, then of
 * the years around it, each library by library from that album's library, until `MIX_MIN_SONGS`
 * songs the caller may play: `BASE_SONGS` songs and `BASE_ALBUMS` albums read in all.
 */
const artistBase = async (
  reader: MixReader,
  random: () => number,
  artist: Doc<"artists">,
): Promise<Pool> => {
  const {
    own,
    taken,
    read,
    byArtist,
    seed: seedId,
  } = await ownSongs(reader, random, artist, BASE_OWN_SONGS);

  const seed =
    own.length >= MIX_MIN_SONGS || seedId === null ? null : await reader.rows.get("albums", seedId);

  if (seed === null) return { own, others: [] };

  const libraries = [
    seed.libraryId,
    ...reader.libraries.filter((libraryId) => libraryId !== seed.libraryId),
  ];

  const { genre, year } = seed;

  const steps: ReadonlyArray<FirstAlbums> = [
    ...(genre === null
      ? []
      : [
          async (libraryId: Id<"libraries">, count: number) =>
            genreAnyYear(reader.rows, libraryId, genre, count),
        ]),
    ...(year === null
      ? []
      : [
          async (libraryId: Id<"libraries">, count: number) =>
            yearAlbums(reader.rows, libraryId, year - YEAR_RANGE, year + YEAR_RANGE, count),
        ]),
  ];

  const fill = { reader, libraries, want: MIX_MIN_SONGS - own.length, taken, except: byArtist };

  return {
    own,
    others: await filledFrom(fill, steps, random, {
      songs: BASE_SONGS - read,
      albums: BASE_ALBUMS,
    }),
  };
};

const artistPool = async (
  reader: MixReader,
  random: () => number,
  artist: Doc<"artists">,
  want: number,
): Promise<Pool> => {
  const { rows } = reader;

  const {
    own,
    taken,
    byArtist,
    seed: seedId,
  } = await ownSongs(reader, random, artist, ARTIST_SONGS_READ);

  if (own.length >= want) return { own, others: [] };

  const seed = seedId === null ? null : await rows.get("albums", seedId);

  if (seed === null) return { own, others: [] };

  const { genre, year } = seed;

  const fromGenre =
    genre === null
      ? []
      : await fillAlbums(
          reader,
          seed.libraryId,
          holdsGenre(rows, genre),
          async (libraryId, count) => genreNear(rows, libraryId, genre, year, count),
        );

  const genreSongs = await songsOf(
    reader,
    shuffled(fromGenre, random),
    want - own.length,
    taken,
    byArtist,
  );

  if (year === null || own.length + genreSongs.length >= want) {
    return { own, others: shuffled(genreSongs, random) };
  }

  const [eraFrom, eraTo] = [year - YEAR_RANGE, year + YEAR_RANGE];

  const fromEra = await fillAlbums(
    reader,
    seed.libraryId,
    holdsYears(rows, eraFrom, eraTo),
    async (libraryId, count) => yearAlbums(rows, libraryId, eraFrom, eraTo, count),
  );

  const eraSongs = await songsOf(
    reader,
    shuffled(fromEra, random),
    want - own.length - genreSongs.length,
    taken,
    byArtist,
  );

  return {
    own,
    others: [...shuffled(genreSongs, random), ...shuffled(eraSongs, random)],
  };
};

/**
 * The songs a mix of `target` chooses from, read until there are `want` of them or the steps run
 * out, each the caller may play.
 */
const poolOf = async (
  reader: MixReader,
  random: () => number,
  target: MixTarget,
  want: number,
): Promise<Pool> => {
  switch (target.kind) {
    case "artist":
      return artistPool(reader, random, target.artist, want);

    case "genre":
      return sampledPool(reader, random, genreRange(reader, target.genre), want);

    case "decade":
      return sampledPool(reader, random, decadeRange(reader, target.from), want);

    default: {
      const exhaustive: never = target;

      return exhaustive;
    }
  }
};

/**
 * Up to `room` of `tracks` in order, at most `ALBUM_CAP` a album and `ARTIST_CAP` an artist,
 * then those the caps held back while room is left.
 */
const capped = (
  tracks: ReadonlyArray<Doc<"tracks">>,
  room: number,
): ReadonlyArray<Doc<"tracks">> => {
  const albums = new Map<Id<"albums">, number>();
  const artists = new Map<Id<"artists">, number>();
  const kept: Array<Doc<"tracks">> = [];
  const held: Array<Doc<"tracks">> = [];

  for (const track of tracks) {
    if (kept.length >= room) break;

    const onAlbum = albums.get(track.albumId) ?? 0;
    const byArtist = artists.get(track.artistId) ?? 0;

    if (onAlbum >= ALBUM_CAP || byArtist >= ARTIST_CAP) {
      held.push(track);
    } else {
      kept.push(track);
      albums.set(track.albumId, onAlbum + 1);
      artists.set(track.artistId, byArtist + 1);
    }
  }

  return [...kept, ...held].slice(0, room);
};

/**
 * A mix's songs from its pool: up to `OWN_SONGS` of the artist's own, in their order, which takes
 * the artist's albums in turn (`albumsInTurn`), outside the caps; the others within the caps; and
 * when the others run short, more of the artist's own, in the same order, so still album by album
 * in turn, up to `MIX_SONGS` in all; all shuffled by `random`, then the first of the artist's own
 * in that order moved to the front, so an artist's mix starts with the artist.
 */
const chosen = (pool: Pool, random: () => number): ReadonlyArray<Id<"tracks">> => {
  const own = pool.own.slice(0, OWN_SONGS);
  const others = capped(pool.others, MIX_SONGS - own.length);
  const more = pool.own.slice(own.length, MIX_SONGS - others.length);
  const ids = shuffled([...own, ...others, ...more], random).map((track) => track._id);
  const owned = new Set(pool.own.map((track) => track._id));
  const lead = ids.find((id) => owned.has(id));

  return lead === undefined ? ids : [lead, ...ids.filter((id) => id !== lead)];
};

const sizeOf = (pool: Pool): number => pool.own.length + pool.others.length;

/** `pool`'s songs, then those of `more` it does not hold; the artist's own album by album in turn. */
const joined = (pool: Pool, more: Pool): Pool => {
  const own = albumsInTurn(unique([...pool.own, ...more.own]));
  const owned = new Set(own.map((track) => track._id));

  return {
    own,
    others: unique([...pool.others, ...more.others]).filter((track) => !owned.has(track._id)),
  };
};

/**
 * The day-free read of a mix of `target`, which Home offers the mix by and its day falls back to:
 * an artist's from a seed of the person and the mix (`artistBase`), a genre's or decade's from the
 * first albums of its range (`rangeBase`), each up to `MIX_MIN_SONGS` songs the caller may play.
 */
const basePool = async (
  reader: MixReader,
  userId: Id<"users">,
  target: MixTarget,
): Promise<Pool> => {
  switch (target.kind) {
    case "artist":
      return artistBase(
        reader,
        seededRandom(`${userId}\u0000${target.kind}\u0000${mixKey(target)}`),
        target.artist,
      );

    case "genre":
      return rangeBase(reader, genreRange(reader, target.genre));

    case "decade":
      return rangeBase(reader, decadeRange(reader, target.from));

    default: {
      const exhaustive: never = target;

      return exhaustive;
    }
  }
};

/**
 * The day-free read of a mix of `target` for `call`'s caller, made under `BASE_READS` alone: it
 * sets the allowance aside from the call's budget, reads through a budget of its own that holds
 * exactly the allowance and libraries decided at the levels the call's walk read (no reads of
 * their own), and gives back what it did not read. So it reads the same in any call that walked
 * the same libraries, whatever the call spent before it. Null, without reading, when the call's
 * budget cannot set the allowance aside.
 */
const baseRead = async (
  call: MixCall,
  userId: Id<"users">,
  target: MixTarget,
): Promise<Pool | null> => {
  if (!call.budget.take(BASE_READS)) return null;

  const allowance = readBudget(BASE_READS);

  const pool = await basePool(
    readerOf(call, budgetedRows(call.db, allowance), null),
    userId,
    target,
  );

  call.budget.settle(allowance.left());

  return pool;
};

/**
 * Whether Home offers `call`'s caller a mix of `target`: its day-free read finds `MIX_MIN_SONGS`
 * songs they may play. Never when the call's budget cannot set aside the read's allowance.
 */
export const mixFills = async (
  call: MixCall,
  userId: Id<"users">,
  target: MixTarget,
): Promise<boolean> => {
  const base = await baseRead(call, userId, target);

  return base !== null && sizeOf(base) >= MIX_MIN_SONGS;
};

/** Whether `day` is a date on the calendar, as YYYY-MM-DD. */
const isCalendarDay = (day: string): boolean => {
  if (!DAY.test(day)) return false;

  const date = new Date(`${day}T00:00:00Z`);

  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
};

/** What `music.library.mix` picks from: the artist, genre, or decade its key names. */
const targetOf = async (
  db: DatabaseReader,
  rows: Rows,
  sees: Gates,
  kind: "artist" | "genre" | "decade",
  key: string,
): Promise<MixTarget> => {
  switch (kind) {
    case "artist": {
      const artistId = db.normalizeId("artists", key);
      const artist = artistId === null ? null : await rows.get("artists", artistId);
      const gate = artist === null ? null : await sees(artist.libraryId);

      return artist === null || gate?.admits(ALBUM_FACTS) !== true
        ? fail("not_found", "No such artist")
        : { kind, artist };
    }

    case "genre":
      return (
        keyedTarget(kind, key) ??
        fail("invalid_args", `Name a genre of 1 to ${MUSIC_BOUNDS.label} characters`)
      );

    case "decade":
      return (
        keyedTarget(kind, key) ??
        fail("invalid_args", "Name a decade by its first year, such as 1990")
      );

    default: {
      const exhaustive: never = kind;

      return exhaustive;
    }
  }
};

/**
 * `music.library.mix`: up to 50 songs the caller may play for a mix, the same all day. It walks the
 * caller's libraries, which reads at most a quarter of its budget, and finds the mix's artist,
 * then makes the day-free read before the day's sample can spend any of the budget, then the
 * day's sample with what is left, adding the day-free songs when the sample finds fewer than
 * `MIX_MIN_SONGS`.
 */
export const mixSongs: Handlers["mix"] = async (ctx, { kind, key, day }, caller) => {
  if (!isCalendarDay(day)) return fail("invalid_args", "Send the day as a date, YYYY-MM-DD");

  const call = await mixCall(ctx.db, caller);
  const { reach, walked, budget } = call;
  const reader = dayReader(call);

  const target = await targetOf(
    ctx.db,
    reader.rows,
    walkedGates(walked, reach.principal, "view", budgetedGates(ctx.db, reach, "view", budget)),
    kind,
    key,
  );

  const base = (await baseRead(call, caller.userId, target)) ?? NO_SONGS;
  const random = seededRandom(`${caller.userId}\u0000${kind}\u0000${key}\u0000${day}`);
  const sampled = await poolOf(reader, random, target, MIX_POOL);
  const pool = sizeOf(sampled) >= MIX_MIN_SONGS ? sampled : joined(sampled, base);

  return { title: mixTitle(target), trackIds: [...chosen(pool, random)] };
};

/** A mix as the commands that list mixes answer it. */
type ListedMix = Awaited<ReturnType<Handlers["decades"]>>[number];

/**
 * The mix of `target` as a list shows it, or null when `base`, its day-free read, found no song
 * the caller may play. `music.library.mix` makes the same read, so a listed mix opens with songs on
 * every day while the data and permissions stay as they were. Its artwork is of the first song
 * found that has some, so it never shows a cover of songs the caller may not play.
 */
const listedMix = async (target: KeyedTarget, base: Pool | null): Promise<ListedMix | null> => {
  const songs = base?.others ?? [];

  if (songs.length === 0) return null;

  const artHash = songs.find((track) => track.artHash !== null)?.artHash ?? null;

  return {
    kind: target.kind,
    key: mixKey(target),
    title: mixTitle(target),
    artUrl: await musicPresenter().art(artHash),
  };
};

/**
 * The newest album year from 0 to `before` that a library holds, `before` left out; null for none.
 * The backend reads a whole range to answer its last row, so this looks in the years ahead of
 * `now` first, which hold few albums, then in the year below, then in twice as many below that,
 * until it finds one: it reads little of a library with albums in most years, and crosses the
 * longest gap in a few ranges.
 */
const newestYear = async (
  rows: Rows,
  libraryId: Id<"libraries">,
  before: number,
  now: number,
  width = 1,
): Promise<number | null> => {
  if (before <= 0) return null;

  const ahead = before > now + 1;
  const from = ahead ? now + 1 : Math.max(0, before - width);

  const [album] = await rows.take(
    "albums",
    (q) =>
      q
        .withIndex("by_library_year", (index) =>
          index.eq("libraryId", libraryId).gte("year", from).lt("year", before),
        )
        .order("desc"),
    1,
  );

  return album?.year ?? newestYear(rows, libraryId, from, now, ahead ? 1 : 2 * width);
};

/**
 * `music.library.decades`: the decade mixes the caller may play, newest first. It steps from each
 * decade that holds an album to the next one down, in the libraries a day-free read looks in, and
 * looks further only in the libraries that held the last one, whatever the years between them. It
 * ends after `DECADES_CHECKED` decades, or once the budget cannot set aside another day-free read,
 * which leaves out the oldest.
 */
export const decadeMixes: Handlers["decades"] = async (ctx, _args, caller) => {
  const call = await mixCall(ctx.db, caller);
  const { rows, libraries } = dayReader(call);
  const now = new Date().getUTCFullYear();

  const from = async (
    newest: ReadonlyArray<{ readonly libraryId: Id<"libraries">; readonly year: number | null }>,
    checks: number,
    found: ReadonlyArray<ListedMix>,
  ): Promise<ReadonlyArray<ListedMix>> => {
    const years = newest.flatMap(({ year }) => (year === null ? [] : [year]));

    if (checks === 0 || years.length === 0) return found;

    const target = { kind: "decade", from: decadeOf(Math.max(...years)) } as const;
    const base = await baseRead(call, caller.userId, target);

    if (base === null) return found;

    const mix = await listedMix(target, base);

    const next = await Promise.all(
      newest.map(async ({ libraryId, year }) => ({
        libraryId,
        year:
          year === null || year < target.from
            ? year
            : await newestYear(rows, libraryId, target.from, now),
      })),
    );

    return from(next, checks - 1, mix === null ? found : [...found, mix]);
  };

  const newest = await Promise.all(
    libraries.slice(0, BASE_LIBRARIES).map(async (libraryId) => ({
      libraryId,
      year: await newestYear(rows, libraryId, YEARS_END, now),
    })),
  );

  return [...(await from(newest, DECADES_CHECKED, []))];
};

/**
 * The mixes of `album`'s genre and decade, for a caller who may play a song of it: that song is of
 * both, so naming them reads nothing. A decade's mix reads from its first whole year to its last, so
 * a year of -0, which sorts before 0, or of 1999.5 names none. They carry no artwork, since the
 * album's own is beside them.
 */
export const albumMixes = (album: Doc<"albums">): Array<ListedMix> =>
  [
    albumMix("genre", album),
    Number.isInteger(album.year) && !Object.is(album.year, -0) ? albumMix("decade", album) : null,
  ].flatMap((target) =>
    target === null
      ? []
      : [{ kind: target.kind, key: mixKey(target), title: mixTitle(target), artUrl: null }],
  );
