import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  between,
  centered,
  closerBy,
  closest,
  cropInto,
  cutTo,
  drawnSize,
  placeIn,
  pulledBy,
  pulledRect,
} from "./flight";
import type { Rect } from "./flight";

const span = fc.integer({ min: 20, max: 1400 });

const place = fc.integer({ min: -400, max: 1400 });

const rect: fc.Arbitrary<Rect> = fc.record({ x: place, y: place, width: span, height: span });

const share = fc.integer({ min: 0, max: 1000 }).map((parts) => parts / 1000);

/** What of the screen a crop draws in: its box, and the photo's own size in it. */
const drawn = (whole: Rect, crop: ReturnType<typeof cropInto>) => {
  const width = whole.width * crop.scaleX;
  const height = whole.height * crop.scaleY;

  return {
    box: {
      x: whole.x + whole.width / 2 + crop.x - width / 2,
      y: whole.y + whole.height / 2 + crop.y - height / 2,
      width,
      height,
    },
    photo: { width: width * crop.innerX, height: height * crop.innerY },
  };
};

const expectSame = (one: Rect, other: Rect): void => {
  for (const side of ["x", "y", "width", "height"] as const) {
    expect(one[side]).toBeCloseTo(other[side], 6);
  }
};

describe("a photo between its square and the screen", () => {
  it("starts in its square, ends in its place, and is in between on the way", () => {
    fc.assert(
      fc.property(rect, rect, rect, share, (square, whole, laid, at) => {
        expectSame(drawn(laid, cropInto(between(square, whole, 0), laid)).box, square);
        expectSame(drawn(laid, cropInto(between(square, whole, 1), laid)).box, whole);

        const { box } = drawn(laid, cropInto(between(square, whole, at), laid));

        expect(box.width).toBeGreaterThanOrEqual(Math.min(square.width, whole.width) - 1e-6);
        expect(box.width).toBeLessThanOrEqual(Math.max(square.width, whole.width) + 1e-6);
      }),
    );
  });

  it("keeps its shape and fills the box all the way", () => {
    fc.assert(
      fc.property(rect, rect, rect, share, (square, whole, laid, at) => {
        const { box, photo } = drawn(laid, cropInto(between(square, whole, at), laid));

        expect(photo.width / photo.height).toBeCloseTo(laid.width / laid.height, 6);
        expect(photo.width).toBeGreaterThanOrEqual(box.width - 1e-6);
        expect(photo.height).toBeGreaterThanOrEqual(box.height - 1e-6);
        expect(Math.min(photo.width - box.width, photo.height - box.height)).toBeCloseTo(0, 6);
      }),
    );
  });
});

describe("a photo pulled down", () => {
  const frame = { width: 400, height: 800 };

  it("goes with the finger and gets smaller, never less than its least size", () => {
    expect(pulledBy(0, 0, 800)).toEqual({ x: 0, y: 0, scale: 1 });
    expect(pulledBy(30, -50, 800)).toEqual({ x: 30, y: -50, scale: 1 });
    expect(pulledBy(0, 320, 800).scale).toBeCloseTo(0.8, 6);
    expect(pulledBy(0, 9000, 800).scale).toBeCloseTo(0.6, 6);
  });

  it("is left from where the finger has it", () => {
    const whole = centered({ width: 400, height: 300 }, { x: 0, y: 0, ...frame });

    expect(pulledRect(whole, { x: 0, y: 0, scale: 1 }, frame)).toEqual(whole);
    expect(pulledRect(whole, { x: 10, y: 100, scale: 0.5 }, frame)).toEqual({
      x: 110,
      y: 425,
      width: 200,
      height: 150,
    });
  });
});

describe("what of a square is between the bars", () => {
  it("cuts what is under them, and is nothing for a square that is all under one", () => {
    const square = { x: 5, y: 80, width: 100, height: 100 };

    expect(cutTo(square, 0, 800)).toEqual(square);
    expect(cutTo(square, 110, 800)).toEqual({ x: 5, y: 110, width: 100, height: 70 });
    expect(cutTo(square, 0, 120)).toEqual({ x: 5, y: 80, width: 100, height: 40 });
    expect(cutTo(square, 180, 800)).toBeNull();
    expect(cutTo(square, 0, 80)).toBeNull();
  });
});

describe("where a photo is on the screen", () => {
  const bars = { top: 114, bottom: 86 };

  it("is whole in the middle, and a video is between the bars", () => {
    fc.assert(
      fc.property(span, span, span, span, (width, height, across, down) => {
        const frame = { width, height: height + 300 };
        const size = { width: across, height: down };

        for (const kind of ["photo", "video"] as const) {
          const room = kind === "video" ? bars : { top: 0, bottom: 0 };
          const at = placeIn(frame, bars, { kind, ...size });

          expect(at.x + at.width / 2).toBeCloseTo(frame.width / 2, 6);
          expect(at.y - room.top).toBeCloseTo(frame.height - room.bottom - at.y - at.height, 6);
          expect(at.x).toBeGreaterThanOrEqual(-1e-6);
          expect(at.y).toBeGreaterThanOrEqual(room.top - 1e-6);
        }
      }),
    );
  });
});

describe("how far a photo zooms", () => {
  it("goes to the photo's own pixels, and a few times its box for a small one", () => {
    expect(closest({ width: 400, height: 300 }, { width: 8064, height: 6048 }, 3)).toBe(6.72);
    expect(closest({ width: 400, height: 300 }, { width: 800, height: 600 }, 3)).toBe(4);
  });

  it("fills the screen with a double tap when there is much room beside the photo", () => {
    const phone = { width: 400, height: 800 };

    expect(closerBy({ width: 400, height: 200 }, phone, 9)).toBe(4);
    expect(closerBy({ width: 400, height: 700 }, phone, 9)).toBe(2.5);
    expect(closerBy({ width: 400, height: 40 }, phone, 9)).toBe(9);
  });
});

describe("a photo's own file", () => {
  const large = fc.integer({ min: 1, max: 60_000 });

  it("is drawn whole up to what the phone has memory for, and in its shape", () => {
    expect(drawnSize({ width: 4032, height: 3024 })).toEqual({ width: 4032, height: 3024 });

    fc.assert(
      fc.property(large, large, (width, height) => {
        const size = drawnSize({ width, height });

        expect(size.width * size.height * 4).toBeLessThanOrEqual(128_000_000);
        expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(16_384);
        expect(Math.abs(size.width * height - size.height * width)).toBeLessThanOrEqual(
          Math.max(width, height),
        );
      }),
    );
  });

  it("is drawn a little smaller for 48 megapixels", () => {
    expect(drawnSize({ width: 8064, height: 6048 })).toEqual({ width: 6531, height: 4898 });
  });
});
