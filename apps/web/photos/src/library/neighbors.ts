import type { MonthBucket, Moment, MonthTiles, Order, Tile, Want } from "@/timeline/tile";
import { isBefore, isMonthBefore } from "@/timeline/tile";

/** The photos on either side of one in a list's order. */
export interface Neighbors {
  /** The photo before it; null at the first, and undefined while it is not loaded. */
  readonly before: Tile | null | undefined;
  /** The photo after it; null at the last, and undefined while it is not loaded. */
  readonly after: Tile | null | undefined;
  /** The tiles to load to know both, and to keep them. */
  readonly wants: ReadonlyArray<Want>;
}

/** The month a photo is in, as `YYYY-MM`. */
export const monthOf = ({ takenAt }: Pick<Moment, "takenAt">): string =>
  new Date(takenAt).toISOString().slice(0, 7);

/**
 * Finds the photos beside `at` by the order alone, so it finds them though `at` itself is gone from
 * the list, as one just put in the trash.
 *
 * @param months - The list's months, in its order.
 * @param tiles - What is loaded of them.
 * @param order - The list's order.
 * @param except - The ids of photos to pass over.
 */
export const neighborsOf = (
  months: ReadonlyArray<MonthBucket>,
  tiles: ReadonlyMap<string, MonthTiles>,
  order: Order,
  at: Moment,
  except: ReadonlySet<string>,
): Neighbors => {
  const own = monthOf(at);
  const wants: Array<Want> = [];

  /** Asks for a month as far as it is loaded, or for more of it. */
  const ask = (month: string, count: number): void => {
    wants.push({ month, count: Math.max(1, count) });
  };

  const findAfter = (): Tile | null | undefined => {
    for (const { month } of months) {
      if (isMonthBefore(order, month, own)) continue;

      const held = tiles.get(month);
      const found = held?.tiles.find((tile) => isBefore(order, at, tile) && !except.has(tile.id));

      ask(month, (held?.tiles.length ?? 0) + (found === undefined && held?.done !== true ? 1 : 0));

      if (found !== undefined || held?.done !== true) return found;
    }

    return null;
  };

  const findBefore = (): Tile | null | undefined => {
    for (const { month, count } of months.toReversed()) {
      if (isMonthBefore(order, own, month)) continue;

      const held = tiles.get(month);

      const found = held?.tiles.findLast(
        (tile) => isBefore(order, tile, at) && !except.has(tile.id),
      );

      // A month loads from its first photo on, so its last one is known once all of it is loaded,
      // and any other once one that is not before `at` is.
      if (
        held === undefined ||
        !(held.done || held.tiles.some((tile) => !isBefore(order, tile, at)))
      ) {
        ask(month, Math.max(count, (held?.tiles.length ?? 0) + 1));

        return undefined;
      }

      ask(month, held.tiles.length);

      if (found !== undefined) return found;
    }

    return null;
  };

  const before = findBefore();
  const after = findAfter();

  return { before, after, wants };
};
