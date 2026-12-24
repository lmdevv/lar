import { MIN_SEGMENT_MS } from "@lar-media/contracts/segments";
import type { MediaSegment } from "@lar-media/contracts/segments";
import { clampTrimRange } from "@lar-media/ui/components/scrubber-trim";
import { describe, expect, it } from "vitest";

import { formatSegmentInput, planSegmentEdit } from "@/lib/segment-edits";

import {
  applyEdgeMs,
  defaultNewKind,
  defaultNewRange,
  isUnchangedManualEdit,
  parseDraftMs,
  pickInitialSegment,
  trimRangeForDraft,
} from "./segment-editor";

const intro: MediaSegment = {
  kind: "intro",
  source: "manual",
  startMs: 5_000,
  endMs: 35_000,
  confidence: 1,
};

const credits: MediaSegment = {
  kind: "credits",
  final: true,
  source: "chapter",
  startMs: 540_000,
  endMs: 600_000,
  confidence: 0.9,
};

const emptyFile = (durationMs: number) => ({
  durationMs,
  segments: [],
  suppressed: [],
  seed: false,
});

describe("segment editor helpers", () => {
  it("clamps parsed timestamps to the file duration", () => {
    expect(parseDraftMs("00:03.251", 60_000)).toBe(3_251);
    expect(parseDraftMs("60", 60_000)).toBe(60_000);
    expect(parseDraftMs("60.001", 60_000)).toBeNull();
    expect(parseDraftMs("1:00.001", 60_000)).toBeNull();
    expect(parseDraftMs("", 60_000)).toBeNull();
  });

  it("produces MIN_SEGMENT_MS-valid ranges from defaultNewRange and clampTrimRange", () => {
    const durationMs = 600_000;

    expect(defaultNewRange(10_000, durationMs)).toEqual({ startMs: 10_000, endMs: 40_000 });
    expect(defaultNewRange(598_000, durationMs)).toEqual({ startMs: 570_000, endMs: 600_000 });
    expect(defaultNewRange(500, 1_500)).toEqual({ startMs: 0, endMs: 1_500 });

    const edgeRanges = [
      defaultNewRange(durationMs - MIN_SEGMENT_MS, durationMs),
      defaultNewRange(durationMs - MIN_SEGMENT_MS + 1, durationMs),
      clampTrimRange(
        "start",
        40_000,
        { startMs: 10_000, endMs: 40_000 },
        durationMs,
        MIN_SEGMENT_MS,
      ),
      clampTrimRange("end", 10_000, { startMs: 10_000, endMs: 40_000 }, durationMs, MIN_SEGMENT_MS),
    ];

    for (const range of edgeRanges) {
      expect(range.endMs - range.startMs).toBeGreaterThanOrEqual(MIN_SEGMENT_MS);
      expect(
        planSegmentEdit(emptyFile(durationMs), {
          action: "save",
          original: null,
          draft: {
            kind: "intro",
            start: formatSegmentInput(range.startMs),
            end: formatSegmentInput(range.endMs),
            final: false,
            seed: false,
          },
        }),
      ).toHaveProperty("changes");
    }
  });

  it("detects unchanged manual edits while allowing changed edits and auto detections", () => {
    const baseDraft = {
      kind: "intro" as const,
      start: "00:05",
      end: "00:35",
      final: false,
      seed: false,
    };

    expect(isUnchangedManualEdit(intro, baseDraft, 600_000)).toBe(true);
    expect(isUnchangedManualEdit(intro, { ...baseDraft, start: "5" }, 600_000)).toBe(true);
    expect(isUnchangedManualEdit(intro, { ...baseDraft, start: "00:06" }, 600_000)).toBe(false);
    expect(isUnchangedManualEdit(intro, { ...baseDraft, kind: "recap" }, 600_000)).toBe(false);
    expect(isUnchangedManualEdit(intro, { ...baseDraft, seed: true }, 600_000, false)).toBe(false);
    expect(isUnchangedManualEdit(intro, { ...baseDraft, seed: true }, 600_000, true)).toBe(true);
    expect(isUnchangedManualEdit(null, baseDraft, 600_000)).toBe(false);
    expect(
      isUnchangedManualEdit(
        credits,
        { kind: "credits", start: "09:00", end: "10:00", final: true, seed: false },
        600_000,
      ),
    ).toBe(false);

    const manualCredits: MediaSegment = { ...credits, source: "manual", confidence: 1 };

    expect(
      isUnchangedManualEdit(
        manualCredits,
        { kind: "credits", start: "09:00", end: "", final: true, seed: false },
        600_000,
      ),
    ).toBe(true);
    expect(
      isUnchangedManualEdit(
        manualCredits,
        { kind: "credits", start: "09:00", end: "10:00", final: false, seed: false },
        600_000,
      ),
    ).toBe(false);
  });

  it("keeps startMs <= endMs when setting an edge past the opposite boundary", () => {
    const current = { startMs: 10_000, endMs: 30_000 };

    expect(applyEdgeMs("start", 15_000, current, 600_000)).toEqual({
      startMs: 15_000,
      endMs: 30_000,
    });
    expect(applyEdgeMs("start", 50_000, current, 600_000)).toEqual({
      startMs: 50_000,
      endMs: 50_000 + MIN_SEGMENT_MS,
    });
    expect(applyEdgeMs("start", 599_500, current, 600_000)).toEqual({
      startMs: 599_500,
      endMs: 600_000,
    });
    expect(applyEdgeMs("end", 4_000, current, 600_000)).toEqual({
      startMs: 4_000 - MIN_SEGMENT_MS,
      endMs: 4_000,
    });
    expect(applyEdgeMs("end", 500, current, 600_000)).toEqual({
      startMs: 0,
      endMs: 500,
    });
  });

  it("avoids picking intro when one already exists", () => {
    expect(defaultNewKind([])).toBe("intro");
    expect(defaultNewKind([intro])).toBe("credits");
    expect(defaultNewKind([intro, credits])).toBe("recap");
  });

  it("selects the segment containing or nearest to the playhead", () => {
    expect(pickInitialSegment([], 10_000)).toBeNull();
    expect(pickInitialSegment([intro, credits], 12_000)).toBe(intro);
    expect(pickInitialSegment([intro, credits], 500_000)).toBe(credits);
    expect(pickInitialSegment([intro, credits], 50_000)).toBe(intro);
  });

  it("syncs scrubber trim bounds from draft text and pins final credits to the end", () => {
    const fallback = { startMs: 5_000, endMs: 35_000 };

    expect(
      trimRangeForDraft(
        { kind: "intro", start: "00:03.251", end: "00:12", final: false, seed: false },
        600_000,
        fallback,
      ),
    ).toEqual({ startMs: 3_251, endMs: 12_000 });

    expect(
      trimRangeForDraft(
        { kind: "credits", start: "09:00", end: "09:10", final: true, seed: false },
        600_000,
        fallback,
      ),
    ).toEqual({ startMs: 540_000, endMs: 600_000 });

    expect(
      trimRangeForDraft(
        { kind: "intro", start: "", end: "", final: false, seed: false },
        600_000,
        fallback,
      ),
    ).toEqual(fallback);
  });
});
