/**
 * The date scrubber's track: how far along it each month is. A month takes room for its photos, and
 * every month takes some, so a drag reaches a month of three photos between months of thousands. The
 * room depends on the months' counts and not on their heights. The track ends at the page's last
 * scroll position, though, so the marks still move a little when a month near the end loads and its
 * height is not the one estimated.
 */
import { yearOf } from "./dates";
import { blockIndexAt, endOf } from "./places";
import type { MonthStack, Place, StackedMonth } from "./places";

/** The months a track is made for, with how many photos each holds and all of them do. */
export interface CountedStack extends MonthStack {
  readonly blocks: ReadonlyArray<StackedMonth & { readonly count: number }>;
  readonly count: number;
}

/** The share of the track split evenly between months; photo counts split the rest. */
const EVEN_SHARE = 0.35;

/** A track over a layout's months. */
export interface Track {
  readonly layout: CountedStack;
  /** How far along the track each month starts, from 0 to 1, and a last entry of 1. */
  readonly starts: ReadonlyArray<number>;
  /** How far along the page's last scroll position is, which the end of the track stands for. */
  readonly reach: number;
}

const alongAt = (layout: CountedStack, starts: ReadonlyArray<number>, y: number): number => {
  const index = blockIndexAt(layout, y);
  const block = layout.blocks[index];

  if (block === undefined) return 0;

  const start = starts[index] ?? 0;
  const end = starts[index + 1] ?? 1;

  return start + Math.min(1, Math.max(0, (y - block.top) / block.height)) * (end - start);
};

/** The track for a page that scrolls to `lastTop` at most. */
export const trackOf = (layout: CountedStack, lastTop: number): Track => {
  const { blocks, count } = layout;
  const starts = [0];
  let along = 0;

  for (const block of blocks) {
    along += EVEN_SHARE / blocks.length + (1 - EVEN_SHARE) * (block.count / count);
    starts.push(Math.min(1, along));
  }

  starts[blocks.length] = 1;

  return { layout, starts, reach: alongAt(layout, starts, lastTop) };
};

/** How far along the track the page is when it shows the timeline from `top`, from 0 to 1. */
export const alongTrack = ({ layout, starts, reach }: Track, top: number): number =>
  reach === 0 ? 0 : Math.min(1, alongAt(layout, starts, top) / reach);

/** The place that is `along` the track, from 0 to 1. */
export const placeAlong = ({ layout, starts, reach }: Track, along: number): Place | null => {
  // The end of the track is the end of the timeline, whatever is still to load before it.
  if (along >= 1 && layout.blocks.length > 0) return endOf(layout.order);

  const at = Math.max(0, along) * reach;
  let index = starts.findIndex((start) => start > at) - 1;

  if (index < 0) index = layout.blocks.length - 1;

  const block = layout.blocks[index];

  if (block === undefined) return null;

  const start = starts[index] ?? 0;
  const end = starts[index + 1] ?? 1;

  return {
    month: block.month,
    share: end > start ? Math.min(1, (at - start) / (end - start)) : 0,
  };
};

/** A year's mark on the track. */
export interface YearMark {
  readonly year: string;
  readonly along: number;
}

/** The years to write along the track, each at its first month, at least `apart` from the last. */
export const yearMarks = (
  { layout, starts, reach }: Track,
  apart: number,
): ReadonlyArray<YearMark> => {
  const marks: Array<YearMark> = [];
  let year = "";

  for (const [index, block] of layout.blocks.entries()) {
    const along = reach === 0 ? 0 : (starts[index] ?? 0) / reach;
    const last = marks.at(-1);

    if (yearOf(block.month) !== year && along <= 1) {
      year = yearOf(block.month);

      if (last === undefined || along - last.along >= apart) marks.push({ year, along });
    }
  }

  return marks;
};
