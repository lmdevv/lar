/**
 * Places in a timeline of months that stand one under another, whatever a client draws in them.
 * Distances are from the top of the timeline.
 */
import { isMonthBefore } from "./tile";
import type { Order } from "./tile";

/** A month and the room it takes. */
export interface StackedMonth {
  readonly month: string;
  readonly top: number;
  readonly height: number;
}

/** Months in `order`, each starting where the one before it ends. */
export interface MonthStack {
  readonly order: Order;
  readonly blocks: ReadonlyArray<StackedMonth>;
  readonly height: number;
}

/** The index of the first item that ends after `y`, or the length when none does. */
export const firstEndingAfter = <Item>(
  items: ReadonlyArray<Item>,
  endOf: (item: Item) => number,
  y: number,
): number => {
  let low = 0;
  let high = items.length;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const item = items[middle];

    if (item !== undefined && endOf(item) > y) high = middle;
    else low = middle + 1;
  }

  return low;
};

/** The index of the month at `y`: the last one for a `y` past the end, 0 for one before it. */
export const blockIndexAt = ({ blocks }: Pick<MonthStack, "blocks">, y: number): number =>
  Math.min(
    firstEndingAfter(blocks, (block) => block.top + block.height, y),
    Math.max(0, blocks.length - 1),
  );

/** The months any part of which is between `from` and `to`. */
export const blocksBetween = <Block extends StackedMonth>(
  { blocks }: { readonly blocks: ReadonlyArray<Block> },
  from: number,
  to: number,
): ReadonlyArray<Block> => {
  const start = firstEndingAfter(blocks, (block) => block.top + block.height, from);
  let end = start;

  while ((blocks[end]?.top ?? to) < to) end += 1;

  return blocks.slice(start, end);
};

/** A place in the timeline that holds as its months load: a share of the way down a month. */
export interface Place {
  readonly month: string;
  /** From 0 at the month's heading to 1 at its end. */
  readonly share: number;
}

/** The place at `y`; null in an empty timeline. */
export const placeAt = (stack: MonthStack, y: number): Place | null => {
  const block = stack.blocks[blockIndexAt(stack, y)];

  if (block === undefined) return null;

  return {
    month: block.month,
    share: Math.min(1, Math.max(0, (y - block.top) / block.height)),
  };
};

/**
 * The end of a timeline in `order`, wherever that is by the time its last photos are loaded: it is
 * past every month.
 */
export const endOf = (order: Order): Place => ({
  month: order === "newest" ? "0000-00" : "9999-99",
  share: 1,
});

/** Where a place is. A month that is gone gives way to the next one, or to the end. */
export const topOfPlace = (stack: MonthStack, place: Place): number => {
  const block = stack.blocks.find((each) => !isMonthBefore(stack.order, each.month, place.month));

  if (block === undefined) return stack.height;

  return block.month === place.month
    ? block.top + Math.round(place.share * block.height)
    : block.top;
};

/**
 * Where a view goes when the photos in it moved, each of which would have it start at one of `tops`
 * to stay put: with the first photo that went where most of the others did, give or take `slack`.
 * One that went elsewhere alone does not take the view with it. Undefined without any.
 */
export const topWithMost = (tops: ReadonlyArray<number>, slack: number): number | undefined => {
  const half = Math.floor((tops.length - 1) / 2);

  // Sorting a copy would do, but an iPhone's JavaScript has no `toSorted`.
  const middle = tops.find((top) => {
    let before = 0;
    let upTo = 0;

    for (const other of tops) {
      if (other < top) before += 1;

      if (other <= top) upTo += 1;
    }

    return before <= half && half < upTo;
  });

  return middle === undefined
    ? undefined
    : (tops.find((top) => Math.abs(top - middle) <= slack) ?? middle);
};
