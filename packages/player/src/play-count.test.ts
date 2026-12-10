import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { heardBetween, heardToCountMs } from "./play-count";

const millis = fc.integer({ min: 0, max: 3_600_000 });

describe("heardToCountMs", () => {
  it("asks for half of a short song", () => {
    expect(heardToCountMs(40_000)).toBe(20_000);
    expect(heardToCountMs(3_000)).toBe(1_500);
  });

  it("asks for 30 seconds of a song a minute long or longer", () => {
    expect(heardToCountMs(60_000)).toBe(30_000);
    expect(heardToCountMs(200_000)).toBe(30_000);
  });

  it("asks for 30 seconds of a song whose duration is unknown or zero", () => {
    expect(heardToCountMs(0)).toBe(30_000);
    expect(heardToCountMs(-1)).toBe(30_000);
    expect(heardToCountMs(Number.NaN)).toBe(30_000);
  });

  it("never asks for more than half a song, nor more than 30 seconds", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 24 * 3_600_000 }), (durationMs) => {
        const asked = heardToCountMs(durationMs);

        expect(asked).toBeGreaterThan(0);
        expect(asked).toBeLessThanOrEqual(30_000);
        expect(asked).toBeLessThanOrEqual(durationMs / 2);
      }),
    );
  });
});

describe("heardBetween", () => {
  it("counts how far the song moved on", () => {
    expect(heardBetween(10_000, 11_000, 11_000)).toBe(1_000);
  });

  it("counts a stretch reported at once, as after the app slept while the song played", () => {
    expect(heardBetween(10_000, 30_000, 30_000)).toBe(20_000);
  });

  it("counts nothing while the song stands still, however long the clock ran", () => {
    expect(heardBetween(10_000, 10_000, 610_000)).toBe(0);
  });

  it("counts nothing for a move back", () => {
    expect(heardBetween(10_000, 2_000, 11_000)).toBe(0);
  });

  it("counts a jump ahead only as far as the player's clock moved, give or take half a second", () => {
    expect(heardBetween(10_000, 150_000, 10_250)).toBe(750);
    expect(heardBetween(10_000, 150_000, 10_000)).toBe(500);
  });

  it("never counts more than the song moved on, nor much more than the clock moved", () => {
    fc.assert(
      fc.property(millis, millis, millis, (fromMs, toMs, clockMs) => {
        const heard = heardBetween(fromMs, toMs, clockMs);

        expect(heard).toBeGreaterThanOrEqual(0);
        expect(heard).toBeLessThanOrEqual(Math.max(0, toMs - fromMs));
        expect(heard).toBeLessThanOrEqual(Math.max(0, clockMs - fromMs) + 500);
      }),
    );
  });
});
