/** Which photos of its months a client shows, wherever it draws them. */
import { isBefore, isMonthBefore } from "./tile";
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
   * Months that take no room, because all their photos are gone but some that arrived while the
   * month held still, or because they came to be then. They stay out until that ends.
   */
  readonly heldOut: ReadonlyArray<ShownMonth>;
}

/** Months in a row of a list: from `first` to `last`, both of them too. */
export interface MonthSpan {
  readonly first: string;
  readonly last: string;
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
  /**
   * The months that hold still like this though nobody selects, and between which none comes to be.
   * A grid in which one photo more moves every photo after it names the ones on the screen. Only for
   * a list whose months the server counts, since those of any other come to be as they load.
   */
  readonly still?: MonthSpan | null;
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

/** Whether a month is one of a span's, or would be between them if there were such a month. */
export const isInSpan = (order: Order, month: string, { first, last }: MonthSpan): boolean =>
  !isMonthBefore(order, month, first) && !isMonthBefore(order, last, month);

/** A month that came to be between months that hold still. */
const heldBack = ({ month, count }: MonthBucket, loaded: MonthTiles | undefined): ShownMonth => ({
  month,
  count: 0,
  tiles: [],
  done: false,
  loaded: loaded?.tiles.length ?? 0,
  from: { loaded, count },
});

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
  { months, tiles, picking = false, still = null, order = "newest" }: MonthsInput,
  previous: ShownMonths | null = null,
): ShownMonths => {
  const before = new Map(
    [...(previous?.blocks ?? []), ...(previous?.heldOut ?? [])].map((shown) => [
      shown.month,
      shown,
    ]),
  );

  const isHeld = (month: string): boolean =>
    previous !== null && still !== null && isInSpan(order, month, still);

  const blocks: Array<ShownMonth> = [];
  const heldOut: Array<ShownMonth> = [];

  for (const bucket of months) {
    const loaded = tiles.get(bucket.month);
    const had = before.get(bucket.month);
    const isStill = isHeld(bucket.month);
    const holds = picking || isStill;

    const isOut = had !== undefined && had.count === 0 && had.from.count > 0;
    const isNew = isStill && (had === undefined || isOut);

    const same =
      had !== undefined &&
      had.from.loaded === loaded &&
      had.from.count === bucket.count &&
      (holds || (had.tiles.length === had.loaded && !isOut));

    const shown = same
      ? had
      : isNew
        ? heldBack(bucket, loaded)
        : showMonth(bucket, loaded, holds ? had : undefined, order);

    if (shown.count > 0) blocks.push(shown);
    else if (shown.loaded > 0 || isNew) heldOut.push(shown);
  }

  return { order, blocks, heldOut };
};
