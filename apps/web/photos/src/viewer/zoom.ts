/**
 * How a photo sits in the viewer: the box it fills when it is shown whole, and how far a person has
 * zoomed into it. Positions are in pixels from the middle of the frame, where the box is centered.
 */

/** A width and height in pixels. */
export interface Size {
  readonly width: number;
  readonly height: number;
}

/** A place in the frame, from its middle. */
export interface Point {
  readonly x: number;
  readonly y: number;
}

/** How much larger than its box a photo is drawn, and how far it is moved. */
export interface Zoom extends Point {
  readonly scale: number;
}

/** The whole photo. */
export const WHOLE: Zoom = { scale: 1, x: 0, y: 0 };

/** How far a double tap or a key zooms in from the whole photo. */
export const CLOSER = 2.5;

/** The least a photo of any size can be zoomed in to. */
const LEAST_CLOSEST = 4;

/** The box a photo of `size` pixels fills in `frame`, never larger than the photo itself. */
export const boxIn = (frame: Size, size: Size): Size => {
  if (size.width <= 0 || size.height <= 0) return { width: 0, height: 0 };

  const scale = Math.min(1, frame.width / size.width, frame.height / size.height);

  return { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
};

/** The furthest a photo of `size` pixels zooms: to its own pixels, or a few times its box. */
export const closest = (box: Size, size: Size): number =>
  box.width === 0 ? 1 : Math.max(LEAST_CLOSEST, size.width / box.width);

const between = (value: number, least: number, most: number): number =>
  Math.min(most, Math.max(least, value));

/** `zoom` moved so the photo covers the frame where it can, and is centered where it cannot. */
export const settled = (zoom: Zoom, box: Size, frame: Size): Zoom => {
  const roomX = Math.max(0, (box.width * zoom.scale - frame.width) / 2);
  const roomY = Math.max(0, (box.height * zoom.scale - frame.height) / 2);

  return {
    scale: zoom.scale,
    // Adding 0 turns -0 into 0.
    x: between(zoom.x, -roomX, roomX) + 0,
    y: between(zoom.y, -roomY, roomY) + 0,
  };
};

/**
 * Zooms to `scale`, from the whole photo up to `most`, and moves what was at `from` to `to`, so what
 * is between two fingers, or under the pointer, stays there.
 */
export const zoomTo = (
  zoom: Zoom,
  scale: number,
  { from, to = from, most }: { readonly from: Point; readonly to?: Point; readonly most: number },
): Zoom => {
  const next = between(scale, 1, most);
  const ratio = next / zoom.scale;

  return {
    scale: next,
    x: to.x - (from.x - zoom.x) * ratio,
    y: to.y - (from.y - zoom.y) * ratio,
  };
};
