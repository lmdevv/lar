import { describe, expect, it } from "vitest";

import { besideButtons } from "./window-buttons";

const SCREEN = { width: 834, height: 1210 };

describe("besideButtons", () => {
  it("takes nothing from an app that fills the screen, in either direction", () => {
    expect(besideButtons(SCREEN, SCREEN)).toBe(0);
    expect(besideButtons({ width: 1210, height: 834 }, SCREEN)).toBe(0);
  });

  it("stays clear of the buttons of a window that is smaller in one way or both", () => {
    expect(besideButtons({ width: 374, height: 660 }, SCREEN)).toBeGreaterThan(44);
    expect(besideButtons({ width: 417, height: 1210 }, SCREEN)).toBeGreaterThan(44);
    expect(besideButtons({ width: 834, height: 700 }, SCREEN)).toBeGreaterThan(44);
    expect(besideButtons({ width: 834, height: 1000 }, SCREEN)).toBeGreaterThan(44);
  });
});
