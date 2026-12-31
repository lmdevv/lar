import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { DENSITIES, LEAST_SIZE, columnsAt, densityFrom, nearestTo, sizeUnder } from "./density";
import { sideOf } from "./grid";

/** Every width a person can have: phones, tablets either way up, and a part of a tablet. */
const width = fc.integer({ min: 320, max: 1400 });

const step = fc.constantFrom(...DENSITIES);

describe("how many photos are in a row", () => {
  it("goes up with each step, and leaves each photo large enough to touch on any phone or tablet", () => {
    fc.assert(
      fc.property(fc.integer({ min: 375, max: 1400 }), (wide) => {
        const [large, middle, small] = DENSITIES.map((each) => columnsAt(wide, each));

        expect(middle).toBeGreaterThan(large ?? 0);
        expect(small).toBeGreaterThan(middle ?? 0);
        expect(sideOf({ width: wide, columns: small ?? 0, heading: 0 })).toBeGreaterThanOrEqual(44);
      }),
    );
  });

  it("is the same on every phone, whose photos grow with the screen instead", () => {
    fc.assert(
      fc.property(fc.integer({ min: 320, max: 599 }), step, (wide, density) => {
        expect(columnsAt(wide, density)).toBe([3, 5, 8][density]);
      }),
    );
  });

  it("stays where it is for a pinch that changes nothing, and never goes against the fingers", () => {
    fc.assert(
      fc.property(width, step, fc.double({ min: 0.1, max: 10, noNaN: true }), (wide, from, by) => {
        const steps = DENSITIES.map((each) => columnsAt(wide, each));
        const columns = columnsAt(wide, from);
        const to = nearestTo(steps, columns / by);

        expect(nearestTo(steps, columns)).toBe(columns);

        if (by > 1) expect(to).toBeLessThanOrEqual(columns);
        else expect(to).toBeGreaterThanOrEqual(columns);
      }),
    );
  });

  it("reaches every step from any other with one pinch", () => {
    fc.assert(
      fc.property(width, step, step, (wide, from, to) => {
        const steps = DENSITIES.map((each) => columnsAt(wide, each));
        const started = columnsAt(wide, from);
        const chosen = columnsAt(wide, to);

        expect(nearestTo(steps, started / (started / chosen))).toBe(chosen);
      }),
    );
  });

  it("is read back as it was kept, and starts with the largest photos", () => {
    expect(DENSITIES.map((each) => densityFrom(String(each)))).toEqual([...DENSITIES]);
    expect([densityFrom(null), densityFrom("9")]).toEqual([0, 0]);
  });
});

describe("the size a pinch draws the grid at", () => {
  it("is the photos' own once they have the columns it chose, also after a turn of the device", () => {
    fc.assert(
      fc.property(width, width, step, step, (wide, turned, from, to) => {
        const started = columnsAt(wide, from);
        const chosen = columnsAt(wide, to);
        const pinch = { scale: started / chosen, from: started, width: wide };

        expect(sizeUnder(pinch, chosen, wide)).toBeCloseTo(1, 9);
        expect(sizeUnder(pinch, columnsAt(turned, to), turned)).toBeCloseTo(1, 9);
      }),
    );
  });

  it("goes on from the photos of the columns before when it changes them", () => {
    const pinch = { scale: 1.4, from: 5, width: 402 };

    expect(402 / 3 / (402 / 5)).toBeCloseTo(sizeUnder(pinch, 5, 402) / sizeUnder(pinch, 3, 402), 9);
  });

  it("is drawn no smaller than its photos fill the screen, and by then has another number", () => {
    fc.assert(
      fc.property(
        width,
        fc.constantFrom(0, 1),
        fc.integer({ min: 1, max: 60 }),
        (wide, at, size) => {
          const steps = DENSITIES.map((each) => columnsAt(wide, each));
          const from = steps[at] ?? 0;
          const pinch = { scale: size / 100, from, width: wide };

          expect(sizeUnder(pinch, from, wide)).toBe(LEAST_SIZE);
          expect(nearestTo(steps, from / pinch.scale)).toBeGreaterThan(from);
        },
      ),
    );
  });
});
