import { assert, constant, integer, property, record } from "fast-check";
import type { Arbitrary } from "fast-check";
import { describe, expect, it } from "vitest";

import { restoredBounds } from "./window-state";
import type { Bounds } from "./window-state";

const laptop: Bounds = { x: 0, y: 25, width: 1512, height: 920 };

const monitorOnTheRight: Bounds = { x: 1512, y: 0, width: 2560, height: 1415 };

/** Windows of at least 200 by 200 that lie wholly inside `display`. */
const insideOf = (display: Bounds): Arbitrary<Bounds> =>
  record({
    width: integer({ min: 200, max: display.width }),
    height: integer({ min: 200, max: display.height }),
  }).chain(({ width, height }) =>
    record({
      x: integer({ min: display.x, max: display.x + display.width - width }),
      y: integer({ min: display.y, max: display.y + display.height - height }),
      width: constant(width),
      height: constant(height),
    }),
  );

describe("restoredBounds", () => {
  it("restores a window on any current display", () => {
    const onLaptop = { x: 100, y: 100, width: 1200, height: 760 };
    const onMonitor = { x: 2000, y: 200, width: 1440, height: 900 };

    expect(restoredBounds(onLaptop, [laptop, monitorOnTheRight])).toStrictEqual(onLaptop);
    expect(restoredBounds(onMonitor, [laptop, monitorOnTheRight])).toStrictEqual(onMonitor);
  });

  it("restores a window that hangs off a display while its title bar can be grabbed", () => {
    const hanging = { x: 1300, y: 600, width: 1200, height: 760 };

    expect(restoredBounds(hanging, [laptop])).toStrictEqual(hanging);
  });

  it("drops a window whose display is gone", () => {
    expect(restoredBounds({ x: 2000, y: 200, width: 1440, height: 900 }, [laptop])).toBeNull();
  });

  it("drops a window whose title bar is above the display or only a sliver is on it", () => {
    expect(restoredBounds({ x: 100, y: -500, width: 1200, height: 760 }, [laptop])).toBeNull();
    expect(restoredBounds({ x: 1450, y: 100, width: 1200, height: 760 }, [laptop])).toBeNull();
    expect(restoredBounds({ x: 100, y: 935, width: 1200, height: 760 }, [laptop])).toBeNull();
  });

  it("restores every window inside a display and no window apart from all of them", () => {
    assert(
      property(insideOf(monitorOnTheRight), (bounds) => {
        expect(restoredBounds(bounds, [laptop, monitorOnTheRight])).toStrictEqual(bounds);
        expect(restoredBounds(bounds, [laptop])).toBeNull();
      }),
    );
  });
});
