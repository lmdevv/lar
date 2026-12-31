import type { PaginationOptions, PaginationResult } from "convex/server";
import { compareValues } from "convex/values";

import { register } from "../../commands/music/genres";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { inOrder } from "../core/lib/inOrder";
import { pageRows } from "../core/lib/paginate";
import { reachOf } from "../core/permissions/grants";
import type { Reach } from "../core/permissions/grants";
import { callBudget } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import { walkMusicLibraries } from "./access";
import { TABLE_BYTES, genreKeyOf } from "./fit";
import { audiencesOf, onShelf } from "./genreShelves";
import type { Shelf } from "./genreShelves";
import { sourcesPage } from "./merged";
import type { MergedList, Ranges } from "./merged";
import { catalogPresenter, musicPresenter } from "./present";
import type { MusicPresenter } from "./present";
import { paid, rowsOf } from "./reads";

/** The share of a call's reads that finding the caller's libraries may spend, as mixes spend it. */
const WALK_SHARE = 0.25;

/** Genres one page holds at most, so each can read its covers. */
const GENRES_PAGE_MAX = 100;

/** Covers a genre answers at most. */
const COVERS = 3;

/** Newest albums read for covers on each of the `COVER_SHELVES` shelves holding most of a genre. */
const COVER_ALBUMS = 6;

const COVER_SHELVES = 2;

/** Genres whose covers one read reserves at once: at row bounds, under 4 MiB. */
const COVERS_AT_ONCE = 20;

/** Shelves one page of a genre's albums merges at most, each reserved an album at its bound. */
const ALBUM_SHELVES_MAX = 200;

/** One genre as its caller sees it: its rows on their shelves, never none. */
interface Genre {
  readonly key: string;
  readonly rows: ReadonlyArray<Doc<"genres">>;
}

/** Reads of a call's genres: its database and budget, and the shelves its caller sees. */
interface GenreReads {
  readonly db: DatabaseReader;
  readonly budget: ReadBudget;
  readonly shelves: ReadonlyArray<Shelf>;
}

/**
 * A genre command's reads. Its shelves are those of each library the walk of the caller's grants
 * reached: hundreds, which all of these commands share, so a genre listed is one they open.
 */
const genreReads = async (db: DatabaseReader, reach: Reach): Promise<GenreReads> => {
  const budget = callBudget(reach);
  const { gates } = await walkMusicLibraries(db, reach, budget.part(WALK_SHARE));
  const audiences = audiencesOf(reach);

  return {
    db,
    budget,
    shelves: gates.flatMap((gate) =>
      audiences.map((audience) => ({ libraryId: gate.library._id, audience })),
    ),
  };
};

/** Up to `count` genres of each shelf, which the budget always pays for (`WALK_SHARE`). */
const genreRows = async (
  { db, budget, shelves }: GenreReads,
  range: { readonly after: string; readonly through: string | null },
  count: number,
): Promise<ReadonlyArray<ReadonlyArray<Doc<"genres">>>> => {
  const read = async ({ libraryId, audience }: Shelf) =>
    db
      .query("genres")
      .withIndex("by_library_key", (q) => {
        const from = q.eq("libraryId", libraryId).eq("audience", audience).gt("key", range.after);

        return range.through === null ? from : from.lte("key", range.through);
      })
      .take(count);

  const found: Array<ReadonlyArray<Doc<"genres">>> = [];

  await paid(budget, rowsOf("genres", count * shelves.length, shelves.length), async () => {
    found.push(...(await Promise.all(shelves.map(read))));

    return found.flat();
  });

  if (found.length < shelves.length) throw new Error("A genre list could not pay for its shelves");

  return found;
};

/** `rows` gathered by genre, in name order. */
const grouped = (rows: ReadonlyArray<Doc<"genres">>): ReadonlyArray<Genre> => {
  const genres = new Map<string, Array<Doc<"genres">>>();

  for (const row of rows) genres.set(row.key, [...(genres.get(row.key) ?? []), row]);

  return [...genres]
    .map(([key, held]) => ({ key, rows: held }))
    .toSorted((one, other) => compareValues(one.key, other.key));
};

/**
 * One page of the caller's genres by name. It reads each shelf from the cursor on and answers the
 * genres up to the frontier, the least last row of a shelf that may hold more: every shelf was
 * read past it, so each genre has all its rows. The cursor is the key of a genre it answered.
 */
const genrePage = async (
  reads: GenreReads,
  options: PaginationOptions,
): Promise<PaginationResult<Genre>> => {
  const { budget, shelves } = reads;
  const after = options.cursor ?? "";
  const through = options.endCursor === undefined ? null : options.endCursor;

  if (shelves.length === 0) return { page: [], isDone: true, continueCursor: after };

  const wanted =
    through === null ? Math.min(pageRows(options.numItems), GENRES_PAGE_MAX) : GENRES_PAGE_MAX;

  const each = Math.min(
    wanted + 1,
    Math.max(1, Math.floor(budget.left().bytes / 2 / TABLE_BYTES.genres / shelves.length)),
  );

  const found = await genreRows(reads, { after, through }, each);

  // A shelf holds nothing more for the page once it was read to its end or to the end cursor.
  const frontier = found
    .flatMap((rows) => (rows.length < each ? [] : rows.slice(-1)))
    .map((row) => row.key)
    .filter((key) => key !== through)
    .toSorted(compareValues)[0];

  const genres = grouped(found.flat()).filter(
    ({ key }) => frontier === undefined || compareValues(key, frontier) <= 0,
  );

  const page = genres.slice(0, wanted);
  const complete = frontier === undefined && genres.length <= wanted;
  const last = page.at(-1)?.key ?? after;

  if (through === null) return { page, isDone: complete, continueCursor: last };

  // A page reloaded up to its end cursor holds every genre up to it, or asks to be split.
  return complete
    ? { page, isDone: false, continueCursor: through }
    : {
        page,
        isDone: false,
        continueCursor: through,
        splitCursor: last,
        pageStatus: "SplitRequired",
      };
};

/** The genre `named` in any spelling; one the caller sees no album of is not found. */
const requireGenre = async ({ db, budget, shelves }: GenreReads, named: string): Promise<Genre> => {
  const key = genreKeyOf(named);

  const rows = await paid(budget, rowsOf("genres", shelves.length, shelves.length), async () => {
    const found = await Promise.all(
      shelves.map(async ({ libraryId, audience }) =>
        db
          .query("genres")
          .withIndex("by_library_key", (q) =>
            q.eq("libraryId", libraryId).eq("audience", audience).eq("key", key),
          )
          .first(),
      ),
    );

    return found.filter((row) => row !== null);
  });

  return rows === null || rows.length === 0 ? fail("not_found", "No such genre") : { key, rows };
};

/** The covers of a genre's newest albums, each once. */
const coversOf = async (
  { db, budget }: GenreReads,
  { key, rows }: Genre,
): Promise<ReadonlyArray<string>> => {
  const shelves = rows
    .toSorted((one, other) => other.albumCount - one.albumCount)
    .slice(0, COVER_SHELVES);

  const albums = await paid(
    budget,
    rowsOf("albums", shelves.length * COVER_ALBUMS, shelves.length),
    async () => {
      const found = await Promise.all(
        shelves.map(async (shelf) =>
          db
            .query("albums")
            .withIndex("by_genre", (q) => onShelf(q, shelf, key))
            .order("desc")
            .take(COVER_ALBUMS),
        ),
      );

      return found.flat();
    },
  );

  const hashes = (albums ?? [])
    .toSorted((one, other) => (other.year ?? 0) - (one.year ?? 0))
    .flatMap((album) => (album.artHash === null ? [] : [album.artHash]));

  return [...new Set(hashes)].slice(0, COVERS);
};

const cardOf = async (reads: GenreReads, present: MusicPresenter, genre: Genre) => {
  const covers = await coversOf(reads, genre);
  const artUrls = await Promise.all(covers.map(async (hash) => present.art(hash)));

  const [first] = genre.rows.toSorted((one, other) => one._creationTime - other._creationTime);

  return {
    /** As the first album filed on the oldest of these shelves spelled it. */
    name: first?.name ?? genre.key,
    albumCount: genre.rows.reduce((sum, row) => sum + row.albumCount, 0),
    artUrls: artUrls.filter((url) => url !== null),
  };
};

/** A genre's albums by year, newest first, then those with no year, which key as the least. */
const NEWEST_YEAR: MergedList<Doc<"albums">, number> = {
  order: "desc",
  key: (album) => album.year ?? Number.NEGATIVE_INFINITY,
  keyFrom: (text) => {
    const year = Number(text);

    return text.length > 0 && !Number.isNaN(year) ? year : null;
  },
  rowBytes: TABLE_BYTES.albums,
};

const albumsOn = (
  db: DatabaseReader,
  shelf: Shelf,
  key: string,
): Ranges<Doc<"albums">, number> => ({
  atKey: async (year, tie, count) =>
    db
      .query("albums")
      .withIndex("by_genre", (q) =>
        onShelf(q, shelf, key)
          .eq("year", year === Number.NEGATIVE_INFINITY ? null : year)
          .lt("tie", tie),
      )
      .order("desc")
      .take(count),
  pastKey: async (year, count) =>
    year === Number.NEGATIVE_INFINITY
      ? []
      : db
          .query("albums")
          .withIndex("by_genre", (q) =>
            year === null ? onShelf(q, shelf, key) : onShelf(q, shelf, key).lt("year", year),
          )
          .order("desc")
          .take(count),
});

export const { list, get, albums } = register({
  list: async (ctx, { paginationOpts }, caller) => {
    const reads = await genreReads(ctx.db, await reachOf(ctx.db, caller));
    const found = await genrePage(reads, paginationOpts);
    const present = musicPresenter();

    const batches = Array.from({ length: Math.ceil(found.page.length / COVERS_AT_ONCE) }, (_, n) =>
      found.page.slice(n * COVERS_AT_ONCE, (n + 1) * COVERS_AT_ONCE),
    );

    const cards = await inOrder(batches, async (genres) =>
      Promise.all(genres.map(async (genre) => cardOf(reads, present, genre))),
    );

    return { ...found, page: cards.flat() };
  },
  get: async (ctx, { genre }, caller) => {
    const reads = await genreReads(ctx.db, await reachOf(ctx.db, caller));

    return cardOf(reads, musicPresenter(), await requireGenre(reads, genre));
  },
  albums: async (ctx, { genre, paginationOpts }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const reads = await genreReads(ctx.db, reach);
    const { key, rows } = await requireGenre(reads, genre);

    const page = await sourcesPage(
      reads.budget,
      NEWEST_YEAR,
      rows.slice(0, ALBUM_SHELVES_MAX).map((shelf) => albumsOn(ctx.db, shelf, key)),
      paginationOpts,
    );

    const present = catalogPresenter(ctx.db, reach);

    return {
      ...page,
      page: await Promise.all(page.page.map(async (album) => present.album(album))),
    };
  },
});
