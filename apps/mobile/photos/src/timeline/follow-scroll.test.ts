import { describe, expect, it } from "vitest";

import { contentWidthOf, followScroll, withNextWidth } from "./follow-scroll";
import type { ScrollFollower } from "./follow-scroll";
import { layoutGrid } from "./grid";

const grid = layoutGrid(
  { months: [{ month: "2026-12", count: 900 }], tiles: new Map() },
  { width: 390, columns: 3, heading: 50 },
);

/** A view at `top` after as many moves as there are `widths`, the first of them as it opened. */
const viewOf = (
  jumps: number,
  top: number,
  widths: ReadonlyArray<number>,
): Parameters<ScrollFollower["show"]>[0] => ({
  moves: widths.length - 1,
  shift: 0,
  jumps,
  top,
  widths,
  grid,
});

const OPENED = withNextWidth([], 390);

const JUMPED = withNextWidth(OPENED, 390);

describe("where the scroll view is, by its events", () => {
  it("is under the large title when it said so before the grid had a width", () => {
    const scroll = followScroll();

    scroll.show(viewOf(0, -116, OPENED));
    expect(scroll.read({ y: -168, width: 0, when: 10 })).toBe(0);
    expect(scroll.seen()).toEqual({ at: -168, move: -1, jumps: 0, isHeard: true });
  });

  it("is where a jump sent it, whatever it said before the grid had a width", () => {
    const scroll = followScroll();

    scroll.show(viewOf(0, -116, OPENED));
    scroll.show(viewOf(1, 5000, JUMPED));
    expect(scroll.read({ y: -168, width: 0, when: 10 })).toBeNull();
    expect(scroll.seen()).toEqual({ at: 5000, move: -1, jumps: 1, isHeard: false });
  });

  it("is not told by one event of a width it never had", () => {
    const scroll = followScroll();

    scroll.show(viewOf(0, -116, OPENED));
    scroll.read({ y: 40, width: 390, when: 10 });

    const seen = scroll.seen();

    for (const width of [834, 391, 389, 200]) {
      expect(scroll.read({ y: 900, width, when: 20 })).toBeNull();
      expect(scroll.seen()).toBe(seen);
    }
  });

  it("is told by the second event of a width it never had, if nothing moved in between", () => {
    const scroll = followScroll();
    const moved = { ...viewOf(0, -116, JUMPED), shift: 130 };

    scroll.show(viewOf(0, -116, OPENED));
    expect(scroll.read({ y: 900, width: 200, when: 10 })).toBeNull();
    scroll.show(moved);
    expect(scroll.read({ y: 900, width: 200, when: 20 })).toBeNull();
    expect(scroll.read({ y: 910, width: 200, when: 30 })).toBe(0);
    expect(scroll.seen()).toEqual({ at: 780, move: 1, jumps: 0, isHeard: true });
    expect(scroll.read({ y: 920, width: 200, when: 40 })).toBe(1000);
  });

  it("is told by a width it had at once after one it never had", () => {
    const scroll = followScroll();

    scroll.show(viewOf(0, -116, OPENED));
    scroll.read({ y: 900, width: 200, when: 10 });
    expect(scroll.read({ y: 910, width: 390, when: 20 })).toBe(0);
    expect(scroll.read({ y: 920, width: 200, when: 30 })).toBeNull();
  });

  it("is told by its width as the screen rounds it", () => {
    for (const pixel of [1 / 2, 1 / 3]) {
      for (const room of [390, 390.25, 389.5, 389.6]) {
        const scroll = followScroll();
        const widths = withNextWidth(withNextWidth([], room), room);
        const rounded = Math.round(contentWidthOf({ widths, grid }) / pixel) * pixel;

        scroll.show(viewOf(0, -116, withNextWidth([], room)));
        scroll.show({ ...viewOf(0, -116, widths), shift: 130 });
        scroll.read({ y: 1000, width: Math.fround(rounded), when: 10 });
        expect(scroll.seen()).toMatchObject({ at: 870, move: 1 });
      }
    }
  });

  it("has its room again when it says nothing for many moves, and is told by the last of them", () => {
    for (const room of [320, 390, 834.5]) {
      const scroll = followScroll();
      let widths = withNextWidth([], room);

      scroll.show(viewOf(0, -116, widths));

      for (let jumps = 1; jumps <= 1000; jumps += 1) {
        widths = withNextWidth(widths, room);
        scroll.show(viewOf(jumps, jumps, widths));
        expect(widths.at(-1)).toBeGreaterThanOrEqual(room - 64);
      }

      expect(widths.at(-1)).toBe(room);
      scroll.read({ y: 1010, width: room, when: 10 });
      expect(scroll.seen()).toEqual({ at: 1010, move: 1000, jumps: 1000, isHeard: true });
      // Nothing of before is on its way now, so each move has a width of its own again.
      expect(withNextWidth(widths.slice(-1), room).at(-1)).toBe(room - 1);
    }
  });
});
