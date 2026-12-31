/**
 * The part of a timeline a person sees: which months and rows are in it, what to load for it, and
 * where it goes when the layout changes under it. Distances are from the top of the timeline.
 */
import { isMonthBefore } from "@lar-media/photos-core/tile";
import type { Order, Spot, Want } from "@lar-media/photos-core/tile";

import type { Block, Row, TimelineLayout } from "./layout";

/** The index of the first item that ends after `y`, or the length when none does. */
const firstEndingAfter = <Item>(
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
export const blockIndexAt = (layout: TimelineLayout, y: number): number =>
  Math.min(
    firstEndingAfter(layout.blocks, (block) => block.top + block.height, y),
    Math.max(0, layout.blocks.length - 1),
  );

/** The months any part of which is between `from` and `to`. */
export const blocksBetween = (
  layout: TimelineLayout,
  from: number,
  to: number,
): ReadonlyArray<Block> => {
  const start = firstEndingAfter(layout.blocks, (block) => block.top + block.height, from);
  let end = start;

  while ((layout.blocks[end]?.top ?? to) < to) end += 1;

  return layout.blocks.slice(start, end);
};

/** Where a row's photos end, from the top of its month. */
export const rowBottom = (row: Row): number => row.photoTop + row.height;

/** Some of a month's rows in a run: their indexes from `start` up to but not including `end`. */
export interface RowRange {
  readonly start: number;
  readonly end: number;
}

/** The rows of `block` between `from` and `to`. */
export const rowsBetween = (block: Block, from: number, to: number): RowRange => {
  const start = firstEndingAfter(block.rows, rowBottom, from - block.top);
  let end = start;

  while ((block.rows[end]?.top ?? Number.POSITIVE_INFINITY) < to - block.top) end += 1;

  return { start, end };
};

/** The index of the row that holds the photo at `index` of its month. */
export const rowIndexOf = (block: Block, index: number): number =>
  firstEndingAfter(block.rows, (row) => row.first + row.boxes.length, index);

/** Where a photo is in the layout; null while its month's rows don't hold it. */
export interface Found {
  readonly block: Block;
  readonly blockIndex: number;
  readonly row: Row;
  readonly rowIndex: number;
  /** The photo's index in its month. */
  readonly index: number;
}

/** Finds a photo in the layout. */
export const findTile = (layout: TimelineLayout, spot: Spot): Found | null => {
  const blockIndex = layout.blocks.findIndex((block) => block.month === spot.month);
  const block = layout.blocks[blockIndex];

  if (block === undefined) return null;

  const index = block.tiles.findIndex((tile) => tile.id === spot.id);

  if (index === -1) return null;

  const rowIndex = rowIndexOf(block, index);
  const row = block.rows[rowIndex];

  return row === undefined ? null : { block, blockIndex, row, rowIndex, index };
};

/** A place in the timeline that holds as its months load: a share of the way down a month. */
export interface Place {
  readonly month: string;
  /** From 0 at the month's heading to 1 at its end. */
  readonly share: number;
}

/** The place at `y`; null in an empty timeline. */
export const placeAt = (layout: TimelineLayout, y: number): Place | null => {
  const block = layout.blocks[blockIndexAt(layout, y)];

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
export const topOfPlace = (layout: TimelineLayout, place: Place): number => {
  const block = layout.blocks.find((each) => !isMonthBefore(layout.order, each.month, place.month));

  if (block === undefined) return layout.height;

  return block.month === place.month
    ? block.top + Math.round(place.share * block.height)
    : block.top;
};

/** What stays put on the screen when the layout changes. */
export interface Anchor {
  /** The photos in view, in order, each with its distance from the top of the view. */
  readonly photos: ReadonlyArray<Spot & { readonly offset: number }>;
  /** Where the view starts, for when none of the photos is left. */
  readonly place: Place | null;
}

/** What a person sees between `top` and `bottom`. */
export const anchorAt = (layout: TimelineLayout, top: number, bottom: number): Anchor => ({
  photos: blocksBetween(layout, top, bottom).flatMap((block) => {
    const { start, end } = rowsBetween(block, top, bottom);

    return block.rows.slice(start, end).flatMap((row) =>
      row.boxes.flatMap((_, index) => {
        const tile = block.tiles[row.first + index];

        return tile === undefined
          ? []
          : [{ month: block.month, id: tile.id, offset: block.top + row.photoTop - top }];
      }),
    );
  }),
  place: placeAt(layout, top),
});

/** Where the view must start for each photo of the anchor still in the layout to stay put. */
const topsOf = (layout: TimelineLayout, { photos }: Anchor): ReadonlyArray<number> =>
  photos.flatMap(({ offset, ...spot }) => {
    const found = findTile(layout, spot);

    return found === null ? [] : [found.block.top + found.row.photoTop - offset];
  });

const topOfRest = (layout: TimelineLayout, { place }: Anchor): number =>
  place === null ? 0 : topOfPlace(layout, place);

/**
 * Where the view must start so what the person sees stays put when photos arrive, leave, or change
 * their date: the first photo that went where most of the others did keeps its distance from the top.
 * One that went elsewhere alone does not take the view with it.
 */
export const topOfAnchor = (layout: TimelineLayout, anchor: Anchor): number => {
  const tops = topsOf(layout, anchor);
  const middle = tops.toSorted((one, other) => one - other)[Math.floor((tops.length - 1) / 2)];

  if (middle === undefined) return topOfRest(layout, anchor);

  const { rowHeight, dayHeight } = layout.metrics;

  return tops.find((top) => Math.abs(top - middle) <= rowHeight + dayHeight) ?? middle;
};

/**
 * Where the view must start when the rows are filled anew for another width: the first photo keeps
 * its distance from the top, so as many of the others as fit are still below it.
 */
export const topOfFirst = (layout: TimelineLayout, anchor: Anchor): number =>
  topsOf(layout, anchor)[0] ?? topOfRest(layout, anchor);

/** Whether photos between `from` and `to` are not loaded yet. */
export const waitsBetween = (layout: TimelineLayout, from: number, to: number): boolean =>
  blocksBetween(layout, from, to).some(
    ({ done, top, rowsEnd, height }) => !done && top + rowsEnd < to && top + height > from,
  );

/**
 * The tiles that everything between `from` and `to` needs, top to bottom, the loaded ones too: a
 * month left out is not needed.
 */
export const wantsBetween = (
  layout: TimelineLayout,
  from: number,
  to: number,
): ReadonlyArray<Want> =>
  blocksBetween(layout, from, to).map((block) => {
    const { month, count, loaded, done } = block;
    const start = block.top + block.rowsEnd;
    const end = block.top + block.height;

    if (done || start >= to) return { month, count: Math.max(1, loaded) };

    const last = block.rows.at(-1);
    const placed = last === undefined ? 0 : last.first + last.boxes.length;
    const share = end > to ? (to - start) / (end - start) : 1;
    const needed = placed + Math.ceil(share * (count - placed));

    // The last loaded photos wait for the next ones to fill their row, so ask past them.
    return { month, count: Math.max(needed, loaded + 1) };
  });
