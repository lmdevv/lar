/**
 * How the open photo is drawn between its square in the grid and the whole screen, and how far it
 * zooms. Everything here also runs on the UI thread.
 */
import { boxIn } from "@lar-media/photos-core/frame";
import type { Size } from "@lar-media/photos-core/frame";

/** A box on the screen, from its top left corner, in points. */
export interface Rect extends Size {
  readonly x: number;
  readonly y: number;
}

/** `size` in the middle of `frame`. */
export const centered = (size: Size, frame: Rect): Rect => ({
  x: frame.x + (frame.width - size.width) / 2,
  y: frame.y + (frame.height - size.height) / 2,
  width: size.width,
  height: size.height,
});

/** How a photo follows the finger that pulls it down: moved, and smaller around the middle. */
export interface Pull {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

/** The least of its size a photo keeps while it is pulled down. */
const LEAST_SCALE = 0.6;

/** The share of the screen's height to pull a photo by for its least size and the least dark. */
const FULL_PULL = 0.8;

/** How a photo looks pulled by this much on a screen of this height. */
export const pulledBy = (x: number, y: number, height: number): Pull => {
  "worklet";
  const share = Math.min(1, Math.max(0, y) / Math.max(1, height * FULL_PULL));

  return { x, y, scale: 1 - share * (1 - LEAST_SCALE) };
};

/** Where a box on the screen is once all of the screen is pulled. */
export const pulledRect = (rect: Rect, { x, y, scale }: Pull, frame: Size): Rect => ({
  x: frame.width / 2 + (rect.x - frame.width / 2) * scale + x,
  y: frame.height / 2 + (rect.y - frame.height / 2) * scale + y,
  width: rect.width * scale,
  height: rect.height * scale,
});

/** What of a box is between two heights of the screen; null when nothing is. */
export const cutTo = (rect: Rect, from: number, to: number): Rect | null => {
  const top = Math.max(rect.y, from);
  const bottom = Math.min(rect.y + rect.height, to);

  return bottom <= top ? null : { ...rect, y: top, height: bottom - top };
};

/** The box a `share` of the way from one to another. */
export const between = (from: Rect, to: Rect, share: number): Rect => {
  "worklet";

  return {
    x: from.x + (to.x - from.x) * share,
    y: from.y + (to.y - from.y) * share,
    width: from.width + (to.width - from.width) * share,
    height: from.height + (to.height - from.height) * share,
  };
};

/** How to draw a photo of a fixed size so it fills a box and what is past its edges is cut off. */
interface Crop {
  /** For the view that cuts. */
  readonly x: number;
  readonly y: number;
  readonly scaleX: number;
  readonly scaleY: number;
  /** For the photo in it, which keeps its shape. */
  readonly innerX: number;
  readonly innerY: number;
}

/**
 * Draws a photo that is laid out at `laid` in `box`. Only transforms change when the box does, so
 * nothing is laid out or loaded again on the way.
 */
export const cropInto = (box: Rect, laid: Rect): Crop => {
  "worklet";
  const scaleX = Math.max(1, box.width) / laid.width;
  const scaleY = Math.max(1, box.height) / laid.height;
  const scale = Math.max(scaleX, scaleY);

  return {
    x: box.x + box.width / 2 - (laid.x + laid.width / 2),
    y: box.y + box.height / 2 - (laid.y + laid.height / 2),
    scaleX,
    scaleY,
    innerX: scale / scaleX,
    innerY: scale / scaleY,
  };
};

/** The least that the furthest zoom makes of a photo's box. */
const LEAST_CLOSEST = 4;

/** How far a double tap zooms into a photo that nearly fills the screen. */
const CLOSER = 2.5;

/** From how much larger on a photo is zoomed to fill the screen rather than by {@link CLOSER}. */
const WORTH_FILLING = 1.5;

/** How far a photo of `size` pixels zooms in: to its own pixels, or a few times its box. */
export const closest = (box: Size, size: Size, density: number): number =>
  box.width === 0 ? 1 : Math.max(LEAST_CLOSEST, size.width / (box.width * density));

/** How far a double tap zooms in: a photo with much room beside it fills the screen. */
export const closerBy = (box: Size, frame: Size, most: number): number => {
  if (box.width === 0 || box.height === 0) return 1;

  const fill = Math.max(frame.width / box.width, frame.height / box.height);

  return Math.min(most, fill >= WORTH_FILLING ? fill : CLOSER);
};

/**
 * The most pixels of a photo's own file that are drawn, at 4 bytes each in memory: 128 MB. A phone's
 * 48 megapixels and a long panorama are drawn a little smaller than they are.
 */
const MOST_PIXELS = 32_000_000;

/** The longest side iOS draws in one piece on every phone it runs on. */
const LONGEST = 16_384;

/** The size in pixels to draw a photo's own file at. */
export const drawnSize = ({ width, height }: Size): Size => {
  const scale = Math.min(
    1,
    Math.sqrt(MOST_PIXELS / Math.max(1, width * height)),
    LONGEST / Math.max(1, width, height),
  );

  return { width: Math.floor(width * scale), height: Math.floor(height * scale) };
};

/** How much of the top and the bottom of the screen the viewer's bars take. */
export interface BarRoom {
  readonly top: number;
  readonly bottom: number;
}

/**
 * Where a photo is on the screen, whole. A video stays between the bars, which are there while it
 * plays as iOS's own controls come and go over it.
 */
export const placeIn = (
  frame: Size,
  bars: BarRoom,
  { kind, width, height }: Size & { readonly kind: "photo" | "video" },
): Rect => {
  const top = kind === "video" ? bars.top : 0;
  const bottom = kind === "video" ? bars.bottom : 0;
  const room = { x: 0, y: top, width: frame.width, height: frame.height - top - bottom };

  return centered(boxIn(room, { width, height }), room);
};
