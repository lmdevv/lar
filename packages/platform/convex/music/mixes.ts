import type { NamedTableInfo, QueryInitializer } from "convex/server";

import type { Handlers } from "../../commands/music/library";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { reachOf } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { callBudget } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import { ALBUM_FACTS, budgetedGates, walkMusicLibraries } from "./access";
import type { Gates } from "./access";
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
import { creditsOf } from "./present";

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
 * A day's sample and the read Home offers a mix by are separate reads of different albums, and a
 * day's starting points can land only among albums the caller may play none of, so nothing here
 * relies on the two agreeing. Home offers a mix only when its day-free read (`basePool`) finds
 * `MIX_MIN_SONGS` songs the caller may play, and a mix whose day's sample finds fewer adds that
 * same read's songs: a mix Home offers opens with at least that many on every day.
 */

/** Songs a mix holds at most. */
export const MIX_SONGS = 50;

/** The fewest songs a mix must be able to hold for Home to offer it. */
export const MIX_MIN_SONGS = 15;

/** Songs a mix chooses its 50 from at most: three times as many, so the caps can hold. */
const MIX_POOL = 3 * MIX_SONGS;

/** The artist's own songs an artist's mix holds at most: about half of it. */
const OWN_SONGS = MIX_SONGS / 2;

/**
 * Songs of one album a genre or decade mix, or an artist's mix's other songs, hold at most while
 * its pool has others. An artist's own songs in their mix are spread over their albums instead
 * (`albumsInTurn`).
 */
const ALBUM_CAP = 3;

/**
 * Songs of one artist a genre or decade mix, or an artist's mix's other songs, hold at most while
 * its pool has others. The artist an artist's mix is of holds up to `OWN_SONGS`.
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

/** Albums the day-free read of a genre or decade reads at most, across libraries. */
const BASE_ALBUMS = READ_PER_KEPT * MIX_ALBUMS;

/** Songs read from each album. */
const SONGS_PER_ALBUM = 10;

/** Albums whose songs one read reserves at once, so their worst case stays a small part of a call. */
const ALBUMS_AT_ONCE = 6;

/** Libraries holding what a mix picks that it reads albums from at most. */
const MIX_LIBRARIES = 24;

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

/** What a mix picks songs like: an artist's, a genre's, or a decade's. */
export type MixTarget =
  | { readonly kind: "artist"; readonly artist: Doc<"artists"> }
  | { readonly kind: "genre"; readonly genre: string }
  | { readonly kind: "decade"; readonly from: number };

/** What picking a mix reads through and decides songs by, for one call. */
export interface MixReader {
  readonly rows: Rows;
  /** Whether the caller may play a song: on disk, in a library they play, past a kid's filter. */
  readonly playable: (track: Doc<"tracks">) => Promise<boolean>;
  /** The caller's music libraries, which the genre, decade, and fill steps read albums from. */
  readonly libraries: ReadonlyArray<Id<"libraries">>;
}

/** The songs a mix chooses from, each the caller may play: the artist's own, then the others. */
interface Pool {
  readonly own: ReadonlyArray<Doc<"tracks">>;
  readonly others: ReadonlyArray<Doc<"tracks">>;
}

/**
 * A reader for the caller of `reach`, charging `budget`: songs decided by `play` on their library,
 * and albums read from `libraries`.
 */
export const mixReader = (
  db: DatabaseReader,
  reach: Reach,
  budget: ReadBudget,
  libraries: ReadonlyArray<Id<"libraries">>,
): MixReader => {
  const gates = budgetedGates(db, reach, "play", budget);

  return {
    rows: budgetedRows(db, budget),
    playable: async (track) =>
      !track.missing && ((await gates(track.libraryId))?.admits(trackFacts(track)) ?? false),
    libraries,
  };
};

/** A mix's title: `<Artist> mix`, `<Genre> mix`, or `90s mix`. */
export const mixTitle = (target: MixTarget): string => {
  switch (target.kind) {
    case "artist":
      return `${target.artist.name} mix`;

    case "genre":
      return `${target.genre} mix`;

    case "decade":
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
      return String(target.from);

    default: {
      const exhaustive: never = target;

      return exhaustive;
    }
  }
};

/** The first year of the decade `year` is in. */
export const decadeOf = (year: number): number => Math.floor(year / DECADE_YEARS) * DECADE_YEARS;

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

/** A decade's albums, from its first year to its last, as its mix finds them. */
const decadeRange = (reader: MixReader, from: number): MixRange => {
  const span = { from, to: from + DECADE_YEARS - 1 };

  const fromStart = async (libraryId: Id<"libraries">, count: number) =>
    yearAlbums(reader.rows, libraryId, span.from, span.to, count);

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

/**
 * The day-free read of a genre or decade: `BASE_ALBUMS` shared among the libraries holding it, each
 * library's first in index order, read in the walk's order until `MIX_MIN_SONGS` songs the caller
 * may play.
 */
const startPool = async (reader: MixReader, range: MixRange): Promise<Pool> => {
  const holding = await holdingRange(reader, range);
  const each = share(BASE_ALBUMS, holding.length);

  const albums = await Promise.all(
    holding.map(async (libraryId) => range.fromStart(libraryId, each)),
  );

  return {
    own: [],
    others: await songsOf(reader, albums.flat(), MIX_MIN_SONGS, new Set(), () => false),
  };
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

const artistPool = async (
  reader: MixReader,
  random: () => number,
  artist: Doc<"artists">,
  want: number,
): Promise<Pool> => {
  const { rows } = reader;
  const taken = new Set<Id<"tracks">>();
  const entries = await sameNameArtists(rows, artist, ARTIST_ENTRIES);
  const entryIds = new Set(entries.map((entry) => entry._id));
  const read = await songsCrediting(rows, entries, ARTIST_SONGS_READ);
  const playable = await keep(reader, read, taken, () => false);
  const own = albumsInTurn(shuffled(playable, random));

  if (own.length >= want) return { own, others: [] };

  // The fill starts from an album of the songs the caller may play, never from one they cannot.
  const seedId = mostCommonAlbum(playable);
  const seed = seedId === null ? null : await rows.get("albums", seedId);

  if (seed === null) return { own, others: [] };

  const byArtist = (track: Doc<"tracks">): boolean =>
    creditsOf(track).some((credit) => entryIds.has(credit.artistId));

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
 * the artist's albums in turn (`albumsInTurn`), outside the caps; the others within the caps; more
 * of the artist's own when the others run short; all shuffled by `random`.
 */
const chosen = (pool: Pool, random: () => number): ReadonlyArray<Id<"tracks">> => {
  const own = pool.own.slice(0, OWN_SONGS);
  const others = capped(pool.others, MIX_SONGS - own.length);
  const more = pool.own.slice(own.length, MIX_SONGS - others.length);

  return shuffled([...own, ...others, ...more], random).map((track) => track._id);
};

const sizeOf = (pool: Pool): number => pool.own.length + pool.others.length;

/** `pool`'s songs, then those of `more` it does not hold. */
const joined = (pool: Pool, more: Pool): Pool => {
  const own = unique([...pool.own, ...more.own]);
  const owned = new Set(own.map((track) => track._id));

  return {
    own,
    others: unique([...pool.others, ...more.others]).filter((track) => !owned.has(track._id)),
  };
};

/**
 * The day-free read a mix of `target` is offered by and falls back to: an artist's as its mix reads
 * it, from a seed of the person and the mix (`artistPool`), and a genre's or decade's from the
 * first albums of its range in each library holding it (`startPool`), up to `MIX_MIN_SONGS` songs
 * the caller may play. Home offers the mix only when it finds that many, and the mix adds its
 * songs whenever its day's sample finds fewer, calling it with the same arguments; the mix's other
 * reads stay a small part of its call's budget, so it finds there what it found for Home.
 */
const basePool = async (
  reader: MixReader,
  userId: Id<"users">,
  target: MixTarget,
): Promise<Pool> => {
  switch (target.kind) {
    case "artist":
      return artistPool(
        reader,
        seededRandom(`${userId}\u0000${target.kind}\u0000${mixKey(target)}`),
        target.artist,
        MIX_MIN_SONGS,
      );

    case "genre":
      return startPool(reader, genreRange(reader, target.genre));

    case "decade":
      return startPool(reader, decadeRange(reader, target.from));

    default: {
      const exhaustive: never = target;

      return exhaustive;
    }
  }
};

/** Whether Home offers a mix of `target`: its day-free read finds `MIX_MIN_SONGS` songs. */
export const mixFills = async (
  reader: MixReader,
  userId: Id<"users">,
  target: MixTarget,
): Promise<boolean> => sizeOf(await basePool(reader, userId, target)) >= MIX_MIN_SONGS;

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
      return key.length === 0 || key.length > MUSIC_BOUNDS.label
        ? fail("invalid_args", `Name a genre of 1 to ${MUSIC_BOUNDS.label} characters`)
        : { kind, genre: key };

    case "decade": {
      const from = Number(key);

      return DECADE.test(key) && from % DECADE_YEARS === 0
        ? { kind, from }
        : fail("invalid_args", "Name a decade by its first year, such as 1990");
    }

    default: {
      const exhaustive: never = kind;

      return exhaustive;
    }
  }
};

/** `music.library.mix`: up to 50 songs the caller may play for a mix, the same all day. */
export const mixSongs: Handlers["mix"] = async (ctx, { kind, key, day }, caller) => {
  if (!isCalendarDay(day)) return fail("invalid_args", "Send the day as a date, YYYY-MM-DD");

  const reach = await reachOf(ctx.db, caller);
  const budget = callBudget(reach);
  const walked = await walkMusicLibraries(ctx.db, reach, budget.part(0.25));

  const reader = mixReader(
    ctx.db,
    reach,
    budget,
    walked.gates.map((gate) => gate.library._id),
  );

  const target = await targetOf(
    ctx.db,
    reader.rows,
    budgetedGates(ctx.db, reach, "view", budget),
    kind,
    key,
  );

  const random = seededRandom(`${caller.userId}\u0000${kind}\u0000${key}\u0000${day}`);
  const sampled = await poolOf(reader, random, target, MIX_POOL);

  const pool =
    sizeOf(sampled) >= MIX_MIN_SONGS
      ? sampled
      : joined(sampled, await basePool(reader, caller.userId, target));

  return { title: mixTitle(target), trackIds: [...chosen(pool, random)] };
};
