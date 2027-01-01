import { boxIn } from "@lar-media/photos-core/frame";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { WHOLE, closest, settled, zoomTo } from "./zoom";

const side = fc.integer({ min: 1, max: 9000 });

const size = fc.record({ width: side, height: side });

const spot = fc.record({
  x: fc.integer({ min: -600, max: 600 }),
  y: fc.integer({ min: -600, max: 600 }),
});

describe("a photo in the viewer", () => {
  it("fills the frame whole, in its own shape, and never past its own pixels", () => {
    expect(boxIn({ width: 1000, height: 800 }, { width: 4000, height: 2000 })).toEqual({
      width: 1000,
      height: 500,
    });

    expect(boxIn({ width: 1000, height: 800 }, { width: 200, height: 100 })).toEqual({
      width: 200,
      height: 100,
    });

    expect(boxIn({ width: 1000, height: 800 }, { width: 0, height: 0 })).toEqual({
      width: 0,
      height: 0,
    });
  });

  it("zooms in to its own pixels, and a small one a few times past them", () => {
    expect(closest({ width: 1000, height: 500 }, { width: 8000, height: 4000 })).toBe(8);
    expect(closest({ width: 1000, height: 500 }, { width: 2000, height: 1000 })).toBe(4);
    expect(closest({ width: 200, height: 100 }, { width: 200, height: 100 })).toBe(4);
    expect(closest({ width: 0, height: 0 }, { width: 0, height: 0 })).toBe(1);
  });

  it("keeps what is under the finger there while it zooms", () => {
    fc.assert(
      fc.property(spot, spot, fc.integer({ min: 10, max: 80 }), (from, to, tenths) => {
        const start = { scale: 2, x: 30, y: -20 };
        const next = zoomTo(start, tenths / 10, { from, to, most: 8 });

        // The place in the photo, in the pixels of its box, that is under the finger.
        const before = { x: (from.x - start.x) / start.scale, y: (from.y - start.y) / start.scale };

        expect(before.x * next.scale + next.x).toBeCloseTo(to.x, 6);
        expect(before.y * next.scale + next.y).toBeCloseTo(to.y, 6);
      }),
    );
  });

  it("never leaves the frame half empty beside a photo that could fill it", () => {
    fc.assert(
      fc.property(
        size,
        size,
        spot,
        fc.integer({ min: 10, max: 60 }),
        (frame, photo, moved, tenths) => {
          const box = boxIn(frame, photo);
          const zoom = settled({ scale: tenths / 10, ...moved }, box, frame);
          const width = box.width * zoom.scale;

          if (width <= frame.width) expect(zoom.x).toBe(0);
          else expect(Math.abs(zoom.x)).toBeLessThanOrEqual((width - frame.width) / 2);
        },
      ),
    );
  });

  it("zooms from the whole photo to its own pixels, and no further", () => {
    const box = boxIn({ width: 1000, height: 800 }, { width: 12_000, height: 6000 });
    const most = closest(box, { width: 12_000, height: 6000 });

    expect(most).toBe(12);
    expect(zoomTo(WHOLE, 40, { from: { x: 0, y: 0 }, most }).scale).toBe(12);
    expect(zoomTo(WHOLE, 0.2, { from: { x: 0, y: 0 }, most })).toEqual(WHOLE);
  });
});
