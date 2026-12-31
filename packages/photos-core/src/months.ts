/** Which photos of its months a client shows, wherever it draws them. */
import { isBefore } from "./tile";
import type { MonthBucket, MonthTiles, Order, Tile } from "./tile";

/** One month as it is shown. */
export interface ShownMonth {
  readonly month: string;
  /** The photos in the month: the loaded ones once all are, else the bucket's count. */
  readonly count: number;
  readonly tiles: ReadonlyArray<Tile>;
  /** Whether `tiles` is every photo of the month. */
  readonly done: boolean;
  /** How many of its photos are loaded, those kept out of `tiles` too. */
  readonly loaded: number;
  /** The loaded tiles and count it was made from, to tell an unchanged month. */
  readonly from: { readonly loaded: MonthTiles | undefined; readonly count: number };
}

/** A list's months as they are shown. */
export interface ShownMonths {
  readonly order: Order;
  readonly blocks: ReadonlyArray<ShownMonth>;
  /**
   * Months that take no room because all their photos are gone but some that arrived while the
   * person is selecting, which stay out until that ends.
   */
  readonly heldOut: ReadonlyArray<ShownMonth>;
}

/** What months are shown from. */
export interface MonthsInput {
  /** The months in `order`, each once. */
  readonly months: ReadonlyArray<MonthBucket>;
  /** The loaded tiles by month. A month's entry is replaced, never changed, when its tiles change. */
  readonly tiles: ReadonlyMap<string, MonthTiles>;
  /**
   * Whether the person is selecting photos. Those that arrive in the loaded part of a month then
   * stay out until this ends, so none on the screen makes way for them.
   */
  readonly picking?: boolean;
  /** The order of the months and of their tiles; the newest first unless it says otherwise. */
  readonly order?: Order;
}

const NOTHING_LOADED: MonthTiles = { tiles: [], done: false };

/**
 * A month's loaded tiles without those that arrived in the part of it that `shown` was made from.
 * The rest of a month loads after that part.
 */
const withoutArrivals = (loaded: MonthTiles, shown: ShownMonth, order: Order): MonthTiles => {
  const were = new Set(shown.tiles.map(({ id }) => id));
  const part = shown.from.loaded ?? NOTHING_LOADED;
  const last = part.tiles.at(-1);

  return {
    ...loaded,
    tiles: loaded.tiles.filter(
      (tile) =>
        were.has(tile.id) || (!part.done && (last === undefined || isBefore(order, last, tile))),
    ),
  };
};

const showMonth = (
  { month, count: counted }: MonthBucket,
  loaded: MonthTiles | undefined,
  shown: ShownMonth | undefined,
  order: Order,
): ShownMonth => {
  const all = loaded ?? NOTHING_LOADED;
  const { tiles, done } = shown === undefined ? all : withoutArrivals(all, shown, order);
  const out = all.tiles.length - tiles.length;

  return {
    month,
    count: done ? tiles.length : Math.max(counted - out, tiles.length),
    tiles,
    done,
    loaded: all.tiles.length,
    from: { loaded, count: counted },
  };
};

/**
 * Decides what each month shows. Give it what it said before, and it answers the same object for
 * every month that did not change.
 */
export const showMonths = (
  { months, tiles, picking = false, order = "newest" }: MonthsInput,
  previous: ShownMonths | null = null,
): ShownMonths => {
  const before = new Map(
    [...(previous?.blocks ?? []), ...(previous?.heldOut ?? [])].map((shown) => [
      shown.month,
      shown,
    ]),
  );

  const blocks: Array<ShownMonth> = [];
  const heldOut: Array<ShownMonth> = [];

  for (const bucket of months) {
    const loaded = tiles.get(bucket.month);
    const had = before.get(bucket.month);

    const same =
      had !== undefined &&
      had.from.loaded === loaded &&
      had.from.count === bucket.count &&
      (picking || had.tiles.length === had.loaded);

    const shown = same ? had : showMonth(bucket, loaded, picking ? had : undefined, order);

    if (shown.count > 0) blocks.push(shown);
    else if (shown.loaded > 0) heldOut.push(shown);
  }

  return { order, blocks, heldOut };
};
