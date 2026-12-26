/**
 * Where the first frame of an animated WebP lies. The image's ffmpeg 7.1 cannot decode an animated
 * WebP, but each frame is stored as a still WebP's picture is, so a file of the first alone is a
 * still one. Pure: the start of the file comes in as bytes.
 */

/** How much of a WebP `firstFrameOf` needs: more than any colour profile, which comes first. */
export const WEBP_HEAD = 2 * 1024 * 1024;

/**
 * The first frame of the animated WebP that starts with `head`, or undefined for one that is not,
 * or whose frame reaches past the end the file says it has, or past the picture's edges.
 * `start`, then the file's `length` bytes from `offset`, are a still WebP of it. A frame may cover
 * only a part of the picture, which is of `size`: the filter `inPlace` puts it there, on white.
 */
export const firstFrameOf = (head: Uint8Array) => {
  // `RIFF`, a size, and `WEBP`; then chunks, each a name, a size, and data of an even length.
  const bytes = Buffer.from(head);
  const number = (at: number) => bytes.readUIntLE(at, 3);
  let at = 12;

  if (bytes.toString("latin1", at, at + 4) !== "VP8X") return undefined;

  while (at + 24 <= bytes.length) {
    const length = bytes.readUInt32LE(at + 4);

    if (bytes.toString("latin1", at, at + 4) === "ANMF" && length > 16) {
      const size = { width: number(24) + 1, height: number(27) + 1 };
      const [x, y] = [number(at + 8) * 2, number(at + 11) * 2];

      const fits =
        at + length <= bytes.readUInt32LE(4) &&
        x + number(at + 14) < size.width &&
        y + number(at + 17) < size.height;

      if (!fits) return undefined;
      const inPlace = `pad=${[size.width, size.height, x, y].join(":")}:white`;

      // The frame's place, size, and time take 16 bytes. Its picture's chunks follow.
      bytes.writeUInt32LE(at + length - 24, 4);

      return { start: bytes.subarray(0, at), offset: at + 24, length: length - 16, size, inPlace };
    }

    at += 8 + length + (length % 2);
  }

  return undefined;
};
