import type { MediaSegment } from "@lar-media/contracts/segments";
import { describe, expect, it } from "vitest";

import { formatSegmentInput } from "@/lib/segment-edits";

import {
  defaultNewKind,
  defaultNewRange,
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

describe("segment editor helpers", () => {
  it("formats millisecond timestamps as clean mm:ss or h:mm:ss inputs", () => {
    expect(formatSegmentInput(0)).toBe("00:00");
    expect(formatSegmentInput(3_251)).toBe("00:03.251");
    expect(formatSegmentInput(12_000)).toBe("00:12");
    expect(formatSegmentInput(12_500)).toBe("00:12.5");
    expect(formatSegmentInput(12_050)).toBe("00:12.05");
    expect(formatSegmentInput(368_000)).toBe("06:08");
    expect(formatSegmentInput(3_725_000)).toBe("1:02:05");
  });

  it("parses valid timecode and decimal second inputs inside the file duration", () => {
    expect(parseDraftMs("00:03.251", 60_000)).toBe(3_251);
    expect(parseDraftMs("0:12", 60_000)).toBe(12_000);
    expect(parseDraftMs("1:00", 60_000)).toBe(60_000);
    expect(parseDraftMs("1:02:15", 4_000_000)).toBe(3_735_000);
    expect(parseDraftMs("3.251", 60_000)).toBe(3_251);
    expect(parseDraftMs("60", 60_000)).toBe(60_000);
    expect(parseDraftMs("60.001", 60_000)).toBeNull();
    expect(parseDraftMs("1:00.001", 60_000)).toBeNull();
    expect(parseDraftMs("0:60", 60_000)).toBeNull();
    expect(parseDraftMs("1.2345", 60_000)).toBeNull();
    expect(parseDraftMs("", 60_000)).toBeNull();
  });

  it("chooses a clamped default range for a new segment", () => {
    expect(defaultNewRange(10_000, 600_000)).toEqual({ startMs: 10_000, endMs: 40_000 });
    expect(defaultNewRange(599_500, 600_000)).toEqual({ startMs: 570_000, endMs: 600_000 });
    expect(defaultNewRange(500, 1_500)).toEqual({ startMs: 0, endMs: 1_500 });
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
