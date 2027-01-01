/** A width and height, in pixels or points. */
export interface Size {
  readonly width: number;
  readonly height: number;
}

/** The box a photo of `size` pixels fills in `frame`, never larger than the photo itself. */
export const boxIn = (frame: Size, size: Size): Size => {
  if (size.width <= 0 || size.height <= 0) return { width: 0, height: 0 };

  const scale = Math.min(1, frame.width / size.width, frame.height / size.height);

  return { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
};
