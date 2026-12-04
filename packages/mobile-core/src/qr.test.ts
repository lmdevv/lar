import { describe, expect, it } from "vitest";

import { qrSquares } from "./qr";

const QUIET = 2;

/** The dark modules `path` draws, as `x,y` keys. */
const darkModules = (path: string): ReadonlySet<string> =>
  new Set(
    [...path.matchAll(/M(?<x>\d+) (?<y>\d+)h1v1h-1z/gu)].map(
      (square) => `${square.groups?.["x"] ?? ""},${square.groups?.["y"] ?? ""}`,
    ),
  );

/**
 * Whether the 7×7 finder pattern a scanner locks on to sits with its corner at `left`, `top`:
 * a dark ring, a light ring, and a dark 3×3 centre.
 */
const finderAt = (dark: ReadonlySet<string>, left: number, top: number): boolean =>
  Array.from({ length: 49 }, (_, at) => {
    const x = at % 7;
    const y = Math.floor(at / 7);
    const ring = Math.min(x, y, 6 - x, 6 - y);

    return dark.has(`${String(left + x)},${String(top + y)}`) === (ring !== 1);
  }).every(Boolean);

describe("qrSquares", () => {
  it("draws a QR code a camera can find: finder patterns in three corners inside a quiet zone", () => {
    const { size, path } = qrSquares("https://cinema.home/invite#mi_k57a1b2c3d4e5f6.Zm9vYmFy");
    const dark = darkModules(path);
    const far = size - QUIET - 7;

    expect((size - 2 * QUIET - 21) % 4).toBe(0);
    expect(finderAt(dark, QUIET, QUIET)).toBe(true);
    expect(finderAt(dark, far, QUIET)).toBe(true);
    expect(finderAt(dark, QUIET, far)).toBe(true);
    expect(finderAt(dark, far, far)).toBe(false);

    const inQuietZone = [...dark].filter((key) => {
      const [x = 0, y = 0] = key.split(",").map(Number);

      return Math.min(x, y) < QUIET || Math.max(x, y) >= size - QUIET;
    });

    expect(inQuietZone).toEqual([]);
  });

  it("grows with the text it holds", () => {
    expect(qrSquares("https://cinema.home").size).toBeLessThan(
      qrSquares(`https://cinema.home/invite#mi_${"x".repeat(120)}`).size,
    );
  });
});
