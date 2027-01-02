/** Reference 320x240 rgb24 patch pictures for tone-map readback tests and stand-ins. */

/** One 8-bit sRGB patch colour. */
export type Rgb = readonly [number, number, number];

/** A 320x240 rgb24 picture of the HDR clips' eight patches, `colours` in reading order. */
export const patches = (colours: ReadonlyArray<Rgb>): Uint8Array => {
  const rgb = new Uint8Array(320 * 240 * 3);

  for (let y = 0; y < 240; y += 1) {
    for (let x = 0; x < 320; x += 1) {
      const [r, g, b] = colours[(y < 120 ? 0 : 4) + Math.floor(x / 80)] ?? [0, 0, 0];

      rgb.set([r, g, b], (y * 320 + x) * 3);
    }
  }

  return rgb;
};

/** libplacebo 7.349's BT.2390 picture of the PQ and HLG clips, Debian's under the image's ffmpeg 7.1. */
export const PLACEBO_349: Readonly<Record<"hevc-pq" | "hevc-hlg", ReadonlyArray<Rgb>>> = {
  "hevc-pq": [
    [0, 242, 254],
    [254, 0, 251],
    [254, 0, 1],
    [254, 235, 0],
    [0, 253, 0],
    [0, 246, 254],
    [0, 253, 0],
    [171, 171, 173],
  ],
  "hevc-hlg": [
    [0, 183, 192],
    [208, 43, 196],
    [209, 26, 37],
    [200, 180, 10],
    [0, 172, 25],
    [0, 186, 191],
    [94, 176, 8],
    [142, 142, 143],
  ],
};
