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

const settings = { skipIntros: true, skipRecaps: true, skipCredits: true };

const context = { solo: true, continued: true, episodeNumber: 2, recent: false };

const playhead = { positionMs: 10_570, durationMs: 600_000, playing: true, now: 1_000 };

describe("segment controls", () => {
  it("lets a controller seek for the group without applying personal settings", () => {
    const skips = new SegmentSkips();

    expect(skipOffer([intro], 10_000, { maySeek: false, upNext: false })).toBeUndefined();
    expect(skipOffer([intro], 10_000, { maySeek: true, upNext: false })).toEqual(intro);
    expect(skips.allowsAutomatic(intro, settings, { ...context, solo: false })).toBe(false);
  });

  it("leaves the scene intact and hands final credits to Up Next", () => {
    const first = {
      ...intro,
      kind: "credits",
      final: false,
      startMs: 500_000,
      endMs: 560_000,
    } as const;

    const final = { ...first, final: true, startMs: 580_000, endMs: 600_000 };
    const segments = [first, final];
    const episode = { maySeek: true, upNext: true };

    const skips = new SegmentSkips();

    expect(skipOffer(segments, 510_000, episode)).toEqual(first);
    expect(skips.jump(first, { ...playhead, positionMs: 510_000 })?.targetMs).toBe(560_000);
    expect(skipOffer(segments, 560_000, episode)).toBeUndefined();
    expect(skipOffer(segments, 581_000, episode)).toBeUndefined();
    expect(skipOffer(segments, 581_000, { ...episode, upNext: false })).toEqual(final);
    expect(skips.jump(final, { ...playhead, positionMs: 581_000 })?.targetMs).toBe(599_000);
  });

  it("keeps premieres and fresh starts manual and skips a continued episode once", () => {
    const skips = new SegmentSkips();

    skips.observe([intro], 4800);
    skips.observe([intro], 5100);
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
    expect(skips.allowsAutomatic(intro, settings, context)).toBe(false);
  });

  it("keeps resumes, forward seeks and late arrivals manual", () => {
    const skips = new SegmentSkips();

    skips.observe([intro], 16_000);
    expect(skips.allowsAutomatic(intro, settings, context)).toBe(false);

    const seek = new SegmentSkips();

    seek.observe([intro], 2500);
    seek.observe([intro], 6000);
    expect(seek.allowsAutomatic(intro, settings, context)).toBe(false);

    const late = new SegmentSkips();

    late.observe([], 5250);
    late.observe([intro], 5250);
    expect(late.allowsAutomatic(intro, settings, context)).toBe(false);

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

        expect(skips.allowsAutomatic(intro, settings, context)).toBe(false);
        skips.observe([later], 79_700);
        skips.observe([later], 80_100);
        expect(skips.allowsAutomatic(later, settings, { ...context, recent: true })).toBe(true);
      }),
    );
  });
});
