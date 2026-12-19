import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { SegmentSkips, skipOffer } from "./segment-skips";
import type { MediaSegment } from "./segments";

const intro: MediaSegment = {
  kind: "intro",
  startMs: 5_000,
  endMs: 60_000,
  confidence: 0.95,
  source: "audio",
};

const settings = { skipIntros: true, skipRecaps: true, skipCommercials: true };

const context = { solo: true, continued: true, episodeNumber: 2, recent: false };

const playhead = { positionMs: 10_570, durationMs: 600_000, playing: true, now: 1_000 };

describe("segment controls", () => {
  it("only offers group skips to a controller", () => {
    expect(skipOffer([intro], 10_000, false)).toBeUndefined();
    expect(skipOffer([intro], 10_000, true)).toEqual(intro);
  });

  it.each([true, false])("never seeks through credits (final=%s)", (final) => {
    const credits = { ...intro, kind: "credits", source: "manual", final } as const;
    const skips = new SegmentSkips();

    skips.observe([credits], 4800);
    skips.observe([credits], 5100);
    expect(skipOffer([credits], playhead.positionMs, true)).toBeUndefined();
    expect(skips.allowsAutomatic(credits, settings, context)).toBe(false);
    expect(skips.jump(credits, playhead)).toBeNull();
  });

  it("keeps premieres and fresh starts manual and skips a continued episode once", () => {
    const skips = new SegmentSkips();

    skips.observe([intro], 4800);
    skips.observe([intro], 5100);
    expect(skips.allowsAutomatic(intro, settings, { ...context, solo: false })).toBe(false);
    expect(skips.allowsAutomatic(intro, settings, { ...context, episodeNumber: 1 })).toBe(false);
    expect(skips.allowsAutomatic(intro, settings, { ...context, continued: false })).toBe(false);
    expect(skips.allowsAutomatic(intro, settings, context)).toBe(true);
    expect(skips.jump(intro, playhead)).toEqual({
      targetMs: 60_000,
      fromMs: 10_570,
      playing: true,
      expiresAt: 6_000,
    });
    expect(skips.allowsAutomatic(intro, settings, context)).toBe(false);
  });

  it("ignores stale skip taps and preserves a paused viewer’s position for Undo", () => {
    const skips = new SegmentSkips();

    expect(skips.jump(intro, { ...playhead, positionMs: 59_000 })).toBeNull();
    expect(skips.jump(intro, { ...playhead, playing: false })).toMatchObject({
      fromMs: 10_570,
      playing: false,
    });
  });

  it.each([
    ["resume", undefined, 16_000],
    ["forward seek", 2500, 6000],
    ["late marker", 5250, 5250],
  ] as const)("keeps a %s manual", (_, before, position) => {
    const skips = new SegmentSkips();

    if (before !== undefined) skips.observe([], before);
    skips.observe([intro], position);
    expect(skips.allowsAutomatic(intro, settings, context)).toBe(false);
  });

  it("recognizes an intro at the first tick of a fresh playback", () => {
    const opening = { ...intro, startMs: 0 };
    const fresh = new SegmentSkips();

    fresh.observe([opening], 0);
    fresh.observe([opening], 0);
    expect(fresh.allowsAutomatic(opening, settings, context)).toBe(true);
    fresh.observe([opening], 10_000);
    expect(fresh.allowsAutomatic(opening, settings, context)).toBe(false);
  });

  it("only skips recaps after a recent completion", () => {
    const skips = new SegmentSkips();
    const recap = { ...intro, kind: "recap" } as const;

    skips.observe([recap], 4800);
    skips.observe([recap], 5200);
    expect(skips.allowsAutomatic(recap, settings, context)).toBe(false);
    expect(skips.allowsAutomatic(recap, settings, { ...context, recent: true })).toBe(true);
  });

  it("snoozes a segment after rewinding into or across it without disabling other skips", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: intro.endMs - 1 }), (to) => {
        const skips = new SegmentSkips();
        const later = { ...intro, kind: "recap", startMs: 80_000, endMs: 100_000 } as const;

        skips.observe([intro, later], 70_000);
        skips.observe([intro, later], to);

        if (to < intro.startMs) skips.observe([intro, later], intro.startMs);

        expect(skips.allowsAutomatic(intro, settings, context)).toBe(false);
        skips.observe([later], 79_700);
        skips.observe([later], 80_100);
        expect(skips.allowsAutomatic(later, settings, { ...context, recent: true })).toBe(true);
      }),
    );
  });
});
