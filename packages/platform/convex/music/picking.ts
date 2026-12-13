import type { NamedTableInfo, QueryInitializer } from "convex/server";

import type { DataModel, Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { settleRead } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import { getsOf, rowsOf } from "./reads";
import type { MusicTable, Select } from "./write";

/**
 * How autoplay (`autoplay.ts`) and mixes (`mixes.ts`) find songs like others: the reads that find
 * an artist's songs, and albums of a genre or from some years, written once over `Rows`, which the
 * music store is in a mutation and `budgetedRows` in a query, and the shuffles that order them.
 */

/** Reads of the music tables, charged where the call keeps its budget. */
export interface Rows {
  readonly get: <T extends MusicTable>(table: T, id: Id<T>) => Promise<Doc<T> | null>;
  readonly take: <T extends MusicTable>(
    table: T,
    select: Select<T>,
    count: number,
  ) => Promise<ReadonlyArray<Doc<T>>>;
}

/**
 * Reads for a query that reserve each read's worst case from `budget` before it runs and settle it
 * on what came back (`movies/reads.ts`); a read the budget cannot pay for finds nothing, so a pick
 * comes up short instead of failing the call.
 */
export const budgetedRows = (db: DatabaseReader, budget: ReadBudget): Rows => ({
  get: async (table, id) => {
    const cost = getsOf(table, 1);

    if (!budget.take(cost)) return null;

    const row = await db.get(table, id);

    settleRead(budget, cost, [row]);

    return row;
  },
  take: async (table, select, count) => {
    const cost = rowsOf(table, count);

    if (!budget.take(cost)) return [];

    const start: QueryInitializer<NamedTableInfo<DataModel, typeof table>> = db.query(table);
    const rows = await select(start).take(count);

    settleRead(budget, cost, rows);

    return rows;
  },
});

/** Fisher-Yates shuffle into a new array, drawing from `random`, 0 inclusive to 1 exclusive. */
export const shuffled = <Item>(
  items: ReadonlyArray<Item>,
  random: () => number = Math.random,
): Array<Item> => {
  const result = [...items];

  for (let index = result.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    const current = result[index];
    const swap = result[other];

    if (current === undefined || swap === undefined) continue;

    result[index] = swap;
    result[other] = current;
  }

  return result;
};

/** FNV-1a's 32-bit hash of a string's UTF-16 code units. */
const hashOf = (text: string): number => {
  let hash = 0x81_1c_9d_c5;

  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 0x01_00_01_93);
  }

  return hash >>> 0;
};

/**
 * Numbers from 0 inclusive to 1 exclusive that look random and are the same for the same `seed`:
 * mulberry32 seeded with the seed's hash, so a mix keeps one order for a day.
 */
export const seededRandom = (seed: string): (() => number) => {
  let state = hashOf(seed);

  return () => {
    state = (state + 0x6d_2b_79_f5) | 0;

    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);

    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;

    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

/** Each part's share of `total` split over `parts`, at least 1. */
export const share = (total: number, parts: number): number =>
  Math.max(1, Math.floor(total / Math.max(1, parts)));

/**
 * `artist` and the other artists sharing its name across libraries, `most` in all: its own entry
 * first, since the first entries by name may all be in libraries the person does not see.
 */
export const sameNameArtists = async (
  rows: Rows,
  artist: Doc<"artists">,
  most: number,
): Promise<ReadonlyArray<Doc<"artists">>> => {
  const sameName = await rows.take(
    "artists",
    (q) => q.withIndex("by_key", (index) => index.eq("key", artist.key)),
    most,
  );

  return [artist, ...sameName.filter((entry) => entry._id !== artist._id)].slice(0, most);
};

/**
 * Up to `total` songs crediting any of `entries`, an equal share from each: the songs each one's
 * credits link it to (`trackArtists`), then songs a release before artist credits filed under it
 * as their artist, which have no credits to link, as an artist's page reads them. A credit whose
 * song is gone is skipped.
 */
export const songsCrediting = async (
  rows: Rows,
  entries: ReadonlyArray<Doc<"artists">>,
  total: number,
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const each = share(total, entries.length);

  const songs = await Promise.all(
    entries.map(async (entry) => {
      const links = await rows.take(
        "trackArtists",
        (q) => q.withIndex("by_artist_title", (index) => index.eq("artistId", entry._id)),
        each,
      );

      const [linked, before] = await Promise.all([
        Promise.all(links.map(async (link) => rows.get("tracks", link.trackId))),
        links.length < each
          ? rows.take(
              "tracks",
              (q) =>
                q.withIndex("by_artist", (index) =>
                  index.eq("artistId", entry._id).eq("tagsReader", undefined),
                ),
              each - links.length,
            )
          : [],
      ]);

      return [...linked.filter((track) => track !== null), ...before];
    }),
  );

  return [...new Map(songs.flat().map((track) => [track._id, track])).values()];
};

/** Up to `total` songs whose first credit is one of `entries`, an equal share from each. */
export const songsOfArtists = async (
  rows: Rows,
  entries: ReadonlyArray<Doc<"artists">>,
  total: number,
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const each = share(total, entries.length);

  const songs = await Promise.all(
    entries.map(async (entry) =>
      rows.take(
        "tracks",
        (q) => q.withIndex("by_artist", (index) => index.eq("artistId", entry._id)),
        each,
      ),
    ),
  );

  return songs.flat();
};

/** Up to `count` albums of `genre` in a library from `year` on, the earliest first. */
const genreFromYear = (
  rows: Rows,
  libraryId: Id<"libraries">,
  genre: string,
  year: number,
  count: number,
): Promise<ReadonlyArray<Doc<"albums">>> =>
  rows.take(
    "albums",
    (q) =>
      q.withIndex("by_library_genre", (index) =>
        index.eq("libraryId", libraryId).eq("genre", genre).gte("year", year),
      ),
    count,
  );

/** Up to `count` albums of `genre` in a library earlier than `year`, the latest first. */
const genreBeforeYear = (
  rows: Rows,
  libraryId: Id<"libraries">,
  genre: string,
  year: number,
  count: number,
): Promise<ReadonlyArray<Doc<"albums">>> =>
  rows.take(
    "albums",
    (q) =>
      q
        .withIndex("by_library_genre", (index) =>
          index.eq("libraryId", libraryId).eq("genre", genre).lt("year", year),
        )
        .order("desc"),
    count,
  );

/** Up to `count` albums of `genre` in a library, of any year, those with no year first. */
export const genreAnyYear = (
  rows: Rows,
  libraryId: Id<"libraries">,
  genre: string,
  count: number,
): Promise<ReadonlyArray<Doc<"albums">>> =>
  rows.take(
    "albums",
    (q) =>
      q.withIndex("by_library_genre", (index) =>
        index.eq("libraryId", libraryId).eq("genre", genre),
      ),
    count,
  );

/**
 * Up to `count` albums of `genre` in a library: half from `year` on and half before it, or any
 * year when `year` is null.
 */
export const genreAlbums = async (
  rows: Rows,
  libraryId: Id<"libraries">,
  genre: string,
  year: number | null,
  count: number,
): Promise<ReadonlyArray<Doc<"albums">>> => {
  if (year === null) return genreAnyYear(rows, libraryId, genre, count);

  const half = Math.ceil(count / 2);

  const [later, earlier] = await Promise.all([
    genreFromYear(rows, libraryId, genre, year, half),
    genreBeforeYear(rows, libraryId, genre, year, half),
  ]);

  return [...later, ...earlier].slice(0, count);
};

/**
 * Up to `count` albums of `genre` in a library nearest `year`, as `genreAlbums` picks them, but a
 * side of `year` with fewer than its half leaves the rest to the other side: a library's earliest
 * or latest years still give `count` albums when it holds them.
 */
export const genreNear = async (
  rows: Rows,
  libraryId: Id<"libraries">,
  genre: string,
  year: number | null,
  count: number,
): Promise<ReadonlyArray<Doc<"albums">>> => {
  if (year === null) return genreAnyYear(rows, libraryId, genre, count);

  const later = await genreFromYear(rows, libraryId, genre, year, count);
  const fromLater = Math.min(Math.ceil(count / 2), later.length);

  const earlier =
    fromLater === count
      ? []
      : await genreBeforeYear(rows, libraryId, genre, year, count - fromLater);

  return [...later.slice(0, count - earlier.length), ...earlier];
};

/** Up to `count` albums of a library from the years `from` to `to`, the earliest first. */
export const yearAlbums = async (
  rows: Rows,
  libraryId: Id<"libraries">,
  from: number,
  to: number,
  count: number,
): Promise<ReadonlyArray<Doc<"albums">>> =>
  rows.take(
    "albums",
    (q) =>
      q.withIndex("by_library_year", (index) =>
        index.eq("libraryId", libraryId).gte("year", from).lte("year", to),
      ),
    count,
  );

/** Up to `perAlbum` songs of each of `albums`, in disc and track order. */
export const albumSongs = async (
  rows: Rows,
  albums: ReadonlyArray<Doc<"albums">>,
  perAlbum: number,
): Promise<ReadonlyArray<Doc<"tracks">>> => {
  const songs = await Promise.all(
    albums.map(async (album) =>
      rows.take(
        "tracks",
        (q) => q.withIndex("by_album", (index) => index.eq("albumId", album._id)),
        perAlbum,
      ),
    ),
  );

  return songs.flat();
};
