import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { creditsStartMs } from "./clock";
import {
  activeSegment,
  resolveSegments,
  visibleCreditsAt,
  shouldAutoSkip,
  watchedAtMs,
} from "./segments";
import type { MediaSegment } from "./segments";

const duration = 600_000;

const first = {
  kind: "credits",
  startMs: 510_000,
  endMs: 565_000,
  final: false,
  source: "visual",
  confidence: 0.75,
} as const;

const last = {
  ...first,
  startMs: 588_000,
  endMs: duration,
  final: true,
  source: "chapter",
  confidence: 0.95,
} as const;

const intro = {
  kind: "intro",
  startMs: 1000,
  endMs: 60_000,
  source: "audio",
  confidence: 0.85,
} as const;

describe("file segments", () => {
  it("protects the scene even if another provider calls the first credits final", () => {
    const imported = { ...last, startMs: first.startMs, source: "plex" } as const;
    const segments = resolveSegments([imported, first, last], duration);
    expect(segments).toStrictEqual([first, last]);
    expect(visibleCreditsAt(segments, first.startMs)).toBe(true);
    expect(visibleCreditsAt(segments, first.endMs)).toBe(false);
    expect(visibleCreditsAt(segments, last.startMs)).toBe(true);
    expect(creditsStartMs(duration, segments)).toBe(last.startMs);
    expect(watchedAtMs(segments, duration)).toBe(last.startMs);
    expect(creditsStartMs(duration, [first])).toBe(duration);
    expect(watchedAtMs([first], duration)).toBe(duration);
  });

  it("protects an unexplained tail and treats an ending song as weak evidence", () => {
    const partial = { ...first, source: "plex", final: true, confidence: 0.95 } as const;
    const song = { ...first, startMs: last.startMs, endMs: duration, source: "audio" } as const;
    const timeline = resolveSegments([partial], duration);
    expect(watchedAtMs(timeline, duration)).toBe(duration);
    expect(resolveSegments([song, last], duration)).toEqual([last]);
    expect(visibleCreditsAt([song], song.startMs)).toBe(true);
    expect(watchedAtMs([song], duration)).toBeUndefined();
    expect(creditsStartMs(duration, [song])).toBe(570_000);
    expect(watchedAtMs([first, song], duration)).toBe(duration);
  });

  it("counts playback through a roll with a short unknown tail without advancing over it", () => {
    const roll = { ...first, confidence: 0.92, endMs: duration - 15_000 };

    expect(watchedAtMs([roll], duration)).toBeUndefined();
    expect(creditsStartMs(duration, [roll])).toBe(duration - 10_000);
    expect(watchedAtMs([{ ...roll, source: "manual" }], duration)).toBe(duration);
  });

  it("never promotes a weak final marker into an automatic action", () => {
    const tentative = { ...last, confidence: 0.84 };
    expect(creditsStartMs(duration, [tentative])).toBe(570_000);
    expect(watchedAtMs([tentative], duration)).toBeUndefined();
    expect(watchedAtMs([first, tentative], duration)).toBe(duration);
    expect(visibleCreditsAt([tentative], last.startMs)).toBe(true);
    expect(visibleCreditsAt([{ ...tentative, confidence: 0.54 }], last.startMs)).toBe(false);
    expect(activeSegment([{ ...intro, confidence: 0.54 }], 1000)).toBeUndefined();
    expect(activeSegment([intro], 999)).toBeUndefined();
    expect(activeSegment([intro], 58_000)).toBeUndefined();
  });

  it("respects the viewer's opt-in and the episode context", () => {
    const settings = { skipIntros: true, skipRecaps: true, skipCommercials: true };
    const context = { binge: true, recent: false };
    expect(shouldAutoSkip(intro, {}, context)).toBe(false);
    expect(shouldAutoSkip(intro, settings, context)).toBe(true);
    expect(shouldAutoSkip({ ...intro, confidence: 0.84 }, settings, context)).toBe(false);
    expect(shouldAutoSkip(intro, settings, { ...context, binge: false })).toBe(false);
    const recap = { ...intro, kind: "recap" } as const;
    expect(shouldAutoSkip(recap, settings, context)).toBe(false);
    expect(shouldAutoSkip(recap, settings, { ...context, recent: true })).toBe(true);
    expect(shouldAutoSkip({ ...intro, kind: "preview" }, settings, context)).toBe(false);
  });

  it("keeps corrections and discards invalid or duplicate intervals", () => {
    const corrected = { ...intro, source: "manual", startMs: 9000 } as const;
    expect(
      resolveSegments(
        [
          intro,
          { ...intro, startMs: 90_000, endMs: 125_000 },
          corrected,
          { ...last, endMs: duration + 1 },
          { ...first, startMs: -1 },
          { ...last, confidence: NaN },
        ],
        duration,
      ),
    ).toEqual([corrected]);
  });

  it("bounds and orders repeated publications regardless of detector order", async () => {
    await fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: duration }), { maxLength: 50 }), (starts) => {
        const candidates: MediaSegment[] = starts.map((startMs) => ({
          ...intro,
          kind: "commercial",
          startMs,
          endMs: startMs + 8000,
        }));

        const result = resolveSegments(candidates, duration);
        expect(result.length).toBeLessThanOrEqual(12);
        expect(result).toEqual(resolveSegments(candidates.toReversed(), duration));
        expect(result).toEqual(resolveSegments(result, duration));
        let end = 0;

        for (const segment of result) {
          expect(segment.startMs).toBeGreaterThanOrEqual(end);
          end = segment.endMs;
          expect(end).toBeLessThanOrEqual(duration);
        }
      }),
    );
  });
});
