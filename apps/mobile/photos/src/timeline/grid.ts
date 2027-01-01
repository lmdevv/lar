/**
 * Where the timeline draws each month and photo: a heading over a tight square grid. The months'
 * counts alone say where everything is, so a place is right before anything there is loaded.
 * Distances are in points from the top of the timeline.
 */
import { showMonths } from "@lar-media/photos-core/months";
import type { MonthsInput, ShownMonth, ShownMonths } from "@lar-media/photos-core/months";
import { blocksBetween } from "@lar-media/photos-core/places";
import type { StackedMonth } from "@lar-media/photos-core/places";
import type { Spot, Tile, Want } from "@lar-media/photos-core/tile";
import type { CountedStack } from "@lar-media/photos-core/track";

/** The line between two photos. */
export const GAP = 2;

/** What the squares of a grid are made to. */
export interface Ruling {
  readonly width: number;
  /** How many photos are in a row. */
  readonly columns: number;
  /** The room over each month's photos for its name. */
  readonly heading: number;
}

/** A photo's square is this wide and high. */
export const sideOf = ({ width, columns }: Ruling): number =>
  Math.max(1, (width - GAP * (columns - 1)) / columns);

/** From the start of one square to the start of the next one, across and down. */
export const stepOf = (ruling: Ruling): number => sideOf(ruling) + GAP;

/** A month as it is drawn. */
export interface GridMonth extends ShownMonth, StackedMonth {}

/** The timeline as it is drawn. */
export interface Grid extends CountedStack {
  readonly ruling: Ruling;
  readonly blocks: ReadonlyArray<GridMonth>;
  readonly shown: ShownMonths;
  /** Whether photos that arrived wait to be shown, in months that held still. */
  readonly isHolding: boolean;
}

const heightFor = (count: number, ruling: Ruling): number =>
  ruling.heading + Math.ceil(count / ruling.columns) * stepOf(ruling);

export const isSameRuling = (one: Ruling, other: Ruling): boolean =>
  one.width === other.width && one.columns === other.columns && one.heading === other.heading;

/**
 * Lays out the months of `input`. Give it the last grid, and the same ruling, and a month that
 * did not change and did not move, are the same objects.
 */
export const layoutGrid = (input: MonthsInput, ruling: Ruling, last: Grid | null = null): Grid => {
  const shown = showMonths(input, last?.shown ?? null);
  const same = last !== null && isSameRuling(last.ruling, ruling);
  const had = new Map(same ? last.blocks.map((block) => [block.month, block]) : []);
  let top = 0;
  let count = 0;

  const blocks = shown.blocks.map((month): GridMonth => {
    const before = had.get(month.month);
    const height = heightFor(month.count, ruling);

    const isSame =
      before !== undefined &&
      before.top === top &&
      before.from === month.from &&
      before.tiles === month.tiles &&
      before.count === month.count;

    const block = isSame ? before : { ...month, top, height };

    top += height;
    count += month.count;

    return block;
  });

  const isHolding =
    shown.heldOut.length > 0 || blocks.some(({ loaded, tiles }) => loaded > tiles.length);

  return {
    order: shown.order,
    ruling: same ? last.ruling : ruling,
    blocks,
    shown,
    isHolding,
    height: top,
    count,
  };
};

/** A corner of a photo's square. */
interface Corner {
  readonly left: number;
  readonly top: number;
}

/** The corner of the photo at `index` of its month, from the month's own. */
export const cornerOf = (index: number, ruling: Ruling): Corner => ({
  left: (index % ruling.columns) * stepOf(ruling),
  top: ruling.heading + Math.floor(index / ruling.columns) * stepOf(ruling),
});

/** Some of a month's photos in a run: their indexes from `start` up to but not including `end`. */
export interface Run {
  readonly start: number;
  readonly end: number;
}

/** The photos of `block`, loaded or not, in the rows any part of which is between `from` and `to`. */
export const runBetween = (block: GridMonth, ruling: Ruling, from: number, to: number): Run => {
  const step = stepOf(ruling);
  const top = block.top + ruling.heading;
  const first = Math.max(0, Math.floor((from - top + GAP) / step));
  const past = Math.max(first, Math.ceil((to - top) / step));

  return {
    start: Math.min(block.count, first * ruling.columns),
    end: Math.min(block.count, past * ruling.columns),
  };
};

/** The photo nearest to a point of the grid: its month and its index there. */
export interface Cell {
  readonly month: string;
  readonly index: number;
}

/** The photo at a point, or the nearest one of the month there; null in an empty grid. */
export const cellAt = (grid: Grid, x: number, y: number): Cell | null => {
  const last = grid.blocks.at(-1);

  const block = blocksBetween(grid, y, y + 1)[0] ?? (y < 0 ? grid.blocks[0] : last);

  if (block === undefined) return null;

  const { ruling } = grid;
  const step = stepOf(ruling);
  const row = Math.max(0, Math.floor((y - block.top - ruling.heading) / step));
  const column = Math.min(ruling.columns - 1, Math.max(0, Math.floor(x / step)));

  return { month: block.month, index: Math.min(block.count - 1, row * ruling.columns + column) };
};

/** The photo whose square is at a point; null beside the squares, and where none is loaded. */
export const tileAt = (grid: Grid, x: number, y: number): Tile | null => {
  const block = blocksBetween(grid, y, y + 1)[0];

  if (block === undefined || y < block.top + grid.ruling.heading || x > grid.ruling.width) {
    return null;
  }

  const step = stepOf(grid.ruling);
  const row = Math.floor((y - block.top - grid.ruling.heading) / step);

  return block.tiles[row * grid.ruling.columns + Math.floor(Math.max(0, x) / step)] ?? null;
};

/** The corner of a photo's square from the top of the timeline; null while the grid has it not. */
export const cornerOfPhoto = (grid: Grid, { month, id }: Spot): Corner | null => {
  const block = grid.blocks.find((each) => each.month === month);
  const index = block?.tiles.findIndex((tile) => tile.id === id) ?? -1;

  if (block === undefined || index === -1) return null;

  const { left, top } = cornerOf(index, grid.ruling);

  return { left, top: block.top + top };
};

/**
 * The photos that everything between `from` and `to` needs, top to bottom, the loaded ones too: a
 * month left out is not needed.
 */
export const wantsBetween = (grid: Grid, from: number, to: number): ReadonlyArray<Want> =>
  blocksBetween(grid, from, to).map((block) => {
    const { end } = runBetween(block, grid.ruling, from, to);
    const heldOut = block.loaded - block.tiles.length;

    return {
      month: block.month,
      count: block.done ? Math.max(1, block.loaded) : Math.max(1, block.loaded, end + heldOut),
    };
  });
