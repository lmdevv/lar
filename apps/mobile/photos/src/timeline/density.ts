/** How many photos are in a row: a few steps a pinch goes through, kept on the phone. */
import { GAP } from "./grid";

/** From the largest photos to the smallest. */
const PHONE = [3, 5, 8] as const;

/** On a wider screen a step is the photos' size, so turning the device changes how many fit. */
const WIDE = [160, 112, 72] as const;

/** The narrowest screen that is laid out by the photos' size. */
const WIDE_FROM = 600;

/** A step of the timeline's density: 0 has the largest photos. */
export type Density = 0 | 1 | 2;

export const DENSITIES = [0, 1, 2] as const satisfies ReadonlyArray<Density>;

/** How many photos are in a row of a screen this wide. */
export const columnsAt = (width: number, density: Density): number =>
  width < WIDE_FROM ? PHONE[density] : Math.round((width + GAP) / (WIDE[density] + GAP));

/** The density a kept note names; the largest photos without one. */
export const densityFrom = (kept: string | null): Density =>
  DENSITIES.find((step) => String(step) === kept) ?? 0;

/**
 * Of the numbers of columns a grid can have, the one whose photos are nearest to the size `columns`
 * would make them, by how many times one is larger than the other.
 */
export const nearestTo = (steps: ReadonlyArray<number>, columns: number): number => {
  "worklet";

  return steps.reduce((best, step) =>
    Math.abs(Math.log(step / columns)) < Math.abs(Math.log(best / columns)) ? step : best,
  );
};

/** A pinch: how many times as large as `from` columns on a grid this wide make them the photos are. */
export interface Pinching {
  readonly scale: number;
  readonly from: number;
  readonly width: number;
}

/**
 * The least a grid is drawn at of its own size, which the photos drawn past the screen still fill it
 * with. The next number of columns is there by then, unless the fingers are faster than the phone.
 */
export const LEAST_SIZE = 0.6;

/**
 * How many times its own size a grid is drawn at, so its photos are as large as the pinch has them.
 * A grid of another width came with a turn of the device and not with the pinch, so it has its own.
 */
export const sizeUnder = (pinch: Pinching, columns: number, width: number): number => {
  "worklet";

  return pinch.width === width ? Math.max(LEAST_SIZE, (pinch.scale * columns) / pinch.from) : 1;
};
