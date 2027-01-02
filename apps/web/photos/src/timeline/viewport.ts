/**
 * The part of a timeline a person sees: which months and rows are in it, what to load for it, and
 * where it goes when the layout changes under it. Distances are from the top of the timeline.
 */
import {
  blocksBetween,
  firstEndingAfter,
  placeAt,
  topOfPlace,
  topWithMost,
} from "@lar-media/photos-core/places";
import type { Place } from "@lar-media/photos-core/places";
import type { Spot, Want } from "@lar-media/photos-core/tile";

import type { Block, Row, TimelineLayout } from "./layout";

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
 * their date: as {@link topWithMost} says, by the photos in it.
 */
export const topOfAnchor = (layout: TimelineLayout, anchor: Anchor): number => {
  const { rowHeight, dayHeight } = layout.metrics;

  return topWithMost(topsOf(layout, anchor), rowHeight + dayHeight) ?? topOfRest(layout, anchor);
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
