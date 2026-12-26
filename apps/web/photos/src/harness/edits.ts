/**
 * What other devices do to a collection while a person looks at it: photos that arrive, leave, or
 * change their date, and months the app unloads. The harness and the property tests share these, so
 * both replay the same changes.
 */
import { isNewer } from "../timeline/tile";
import type { MonthBucket, MonthTiles, Tile } from "../timeline/tile";

/** One change to a collection. */
export type Edit =
  /** A photo arrives in the month of its date. */
  | { readonly kind: "add"; readonly tile: Tile }
  | { readonly kind: "remove"; readonly month: string; readonly id: string }
  /** A photo's date changes, which may take it to another month. */
  | {
      readonly kind: "redate";
      readonly month: string;
      readonly id: string;
      readonly takenAt: number;
    }
  /** Two photos of a month trade dates, so they trade places. */
  | {
      readonly kind: "swap";
      readonly month: string;
      readonly one: string;
      readonly other: string;
    }
  /** The app lets go of a month's tiles; the month keeps its photos. */
  | { readonly kind: "unload"; readonly month: string };

/** Reads all the tiles of a month, newest first; none for a month with no photos. */
type ReadMonth = (month: string) => ReadonlyArray<Tile>;

/** The month a date is in, as `YYYY-MM`. */
const monthOfDate = (takenAt: number): string => new Date(takenAt).toISOString().slice(0, 7);

const inOrder = (tiles: ReadonlyArray<Tile>): ReadonlyArray<Tile> =>
  tiles.toSorted((one, other) => (isNewer(one, other) ? -1 : 1));

const swapDates = (tiles: ReadonlyArray<Tile>, one: string, other: string): ReadonlyArray<Tile> => {
  const first = tiles.find(({ id }) => id === one);
  const second = tiles.find(({ id }) => id === other);

  if (first === undefined || second === undefined) return tiles;

  return inOrder(
    tiles.map((tile) => {
      if (tile === first) return { ...second, takenAt: first.takenAt };

      return tile === second ? { ...first, takenAt: second.takenAt } : tile;
    }),
  );
};

/** The whole of each month `edit` changes, as it is after. */
const monthsAfter = (read: ReadMonth, edit: Edit): ReadonlyMap<string, ReadonlyArray<Tile>> => {
  if (edit.kind === "unload") return new Map();

  if (edit.kind === "add") {
    const month = monthOfDate(edit.tile.takenAt);

    return new Map([[month, inOrder([...read(month), edit.tile])]]);
  }

  const tiles = read(edit.month);

  if (edit.kind === "swap") return new Map([[edit.month, swapDates(tiles, edit.one, edit.other)]]);

  const rest = tiles.filter(({ id }) => id !== edit.id);
  const found = tiles.find(({ id }) => id === edit.id);
  const after = new Map<string, ReadonlyArray<Tile>>([[edit.month, rest]]);

  if (edit.kind === "remove" || found === undefined) return after;

  const month = monthOfDate(edit.takenAt);

  return after.set(
    month,
    inOrder([...(after.get(month) ?? read(month)), { ...found, takenAt: edit.takenAt }]),
  );
};

/**
 * What a month loaded as `had` shows once it holds `tiles`: everything as far down as it was loaded,
 * the way a server's live pages keep their ends.
 */
const reloaded = (had: MonthTiles, tiles: ReadonlyArray<Tile>): MonthTiles => {
  if (had.done) return { tiles, done: true };

  const end = had.tiles.at(-1);

  return {
    tiles: end === undefined ? [] : tiles.filter((tile) => !isNewer(end, tile)),
    done: false,
  };
};

/** The months after some of them changed to hold `changed`; a month left empty is gone. */
const recounted = (
  months: ReadonlyArray<MonthBucket>,
  changed: ReadonlyMap<string, ReadonlyArray<Tile>>,
): ReadonlyArray<MonthBucket> => {
  const counts = new Map(months.map(({ month, count }) => [month, count] as const));

  for (const [month, { length }] of changed) {
    if (length === 0) counts.delete(month);
    else counts.set(month, length);
  }

  return [...counts]
    .map(([month, count]) => ({ month, count }))
    .toSorted((one, other) => (one.month < other.month ? 1 : -1));
};

/** A collection that changes, and what is loaded of it. */
export interface LiveCollection {
  readonly months: ReadonlyArray<MonthBucket>;
  /** The loaded tiles by month. */
  readonly tiles: ReadonlyMap<string, MonthTiles>;
  /** The whole of each month that changed since the collection was made. */
  readonly edited: ReadonlyMap<string, ReadonlyArray<Tile>>;
}

/**
 * The collection after `edits`, all in one update.
 *
 * @param made - Reads a month as the collection was made.
 */
export const editCollection = (
  collection: LiveCollection,
  made: ReadMonth,
  edits: ReadonlyArray<Edit>,
): LiveCollection => {
  const tiles = new Map(collection.tiles);
  const edited = new Map(collection.edited);
  let { months } = collection;

  for (const edit of edits) {
    if (edit.kind === "unload") tiles.delete(edit.month);

    const changed = monthsAfter((month) => edited.get(month) ?? made(month), edit);

    for (const [month, whole] of changed) {
      const had = tiles.get(month);

      edited.set(month, whole);

      if (had !== undefined) tiles.set(month, reloaded(had, whole));
    }

    months = recounted(months, changed);
  }

  return { months, tiles, edited };
};
