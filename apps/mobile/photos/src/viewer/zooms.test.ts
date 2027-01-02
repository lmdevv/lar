import { describe, expect, it } from "vitest";

import { WHOLE, isOfNow, makeZooms, resized, scrollerOf, wholeAfter } from "./zooms";
import type { Sized } from "./zooms";

const upright = scrollerOf("photo", 400, 800);

const lying = scrollerOf("photo", 800, 400);

describe("whether a photo is zoomed", () => {
  it("is what its scroll view says, told once for each change", () => {
    const zooms = makeZooms();
    const told: Array<boolean> = [];

    zooms.subscribe(() => told.push(zooms.isIn(upright)));

    for (const scale of [1, 1.005, 1.5, 3, 1]) zooms.tell(upright, { scale, x: 5, y: 9 });

    expect(told).toEqual([true, false]);
    zooms.tell(upright, { scale: 2, x: 5, y: 9 });
    expect(zooms.of(upright)).toEqual({ scale: 2, x: 5, y: 9 });
  });

  it("is told to nobody who stopped listening", () => {
    const zooms = makeZooms();
    const told: Array<boolean> = [];
    const leave = zooms.subscribe(() => told.push(true));

    leave();
    zooms.tell(upright, { scale: 2, x: 0, y: 0 });
    expect(told).toEqual([]);
  });

  it("is no once the screen has another size, and when it has the first one again", () => {
    const zooms = makeZooms();

    zooms.tell(upright, { scale: 3, x: 5, y: 9 });
    // The screen turns, and the scroll view of the first size goes.
    expect(zooms.isIn(lying)).toBe(false);
    expect(zooms.of(lying)).toEqual(WHOLE);
    zooms.forget(upright);
    expect(zooms.isIn(upright)).toBe(false);
    expect(zooms.of(upright)).toEqual(WHOLE);
  });

  it("is each photo's own, as one is left while another is zoomed", () => {
    const zooms = makeZooms();
    const other = scrollerOf("other", 400, 800);

    zooms.tell(upright, { scale: 3, x: 0, y: 0 });
    zooms.tell(other, { scale: 2, x: 0, y: 0 });
    zooms.tell(upright, WHOLE);
    expect([zooms.isIn(upright), zooms.isIn(other)]).toEqual([false, true]);
  });
});

describe("the scroll view of a photo as the screen turns", () => {
  const first: Sized = { width: 400, height: 800, turns: 0 };
  const turned = resized(first, { width: 800, height: 400 });

  it("is given another zoom each time, which is the whole photo each time", () => {
    for (const turns of [0, 1, 2, 3]) {
      expect(wholeAfter(turns)).not.toBe(wholeAfter(turns + 1));
      expect(wholeAfter(turns)).toBeCloseTo(1, 3);
      expect(wholeAfter(turns)).toBeLessThanOrEqual(1);
    }

    expect([first, turned, resized(turned, first)].map(({ turns }) => turns)).toEqual([0, 1, 2]);
  });

  it("is heard of the size it has now, and of none before it", () => {
    const narrow = resized(turned, { width: 500, height: 800 });

    expect(isOfNow(first, first)).toBe(true);
    expect(isOfNow(turned, first)).toBe(false);
    expect([first, turned].map((before) => isOfNow(narrow, before))).toEqual([false, false]);
    expect(isOfNow(turned, { width: 800, height: 800 })).toBe(false);
    expect(isOfNow(turned, { width: 400, height: 400 })).toBe(false);
  });

  it("is still heard after the screen changed by less than a point", () => {
    const now = resized(first, { width: 400.4, height: 800 });

    expect(isOfNow(now, now)).toBe(true);
    expect(isOfNow(now, { width: 400.3, height: 799.7 })).toBe(true);
  });
});
