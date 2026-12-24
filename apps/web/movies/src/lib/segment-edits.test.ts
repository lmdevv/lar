import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  formatSegmentInput,
  kindPillTone,
  parseSegmentMs,
  planSegmentEdit,
  sameRange,
  segmentDotClass,
  segmentKindLabel,
  segmentOrigin,
  segmentRange,
} from "./segment-edits";
import type { SegmentDraft } from "./segment-edits";

const empty = { durationMs: 3_700_000, segments: [], suppressed: [], seed: false };

const intro = { kind: "intro", startMs: 3000, endMs: 45000 } as const;

const detected = { ...intro, source: "audio", confidence: 0.945 } as const;

const manual = { ...intro, source: "manual", confidence: 1 } as const;

const credits = {
  kind: "credits",
  startMs: 3_650_000,
  endMs: empty.durationMs,
  final: true,
} as const;

const draft: SegmentDraft = { kind: "intro", start: "3.251", end: "46", seed: false, final: false };

const saveCredits = (final: boolean, end: string) =>
  planSegmentEdit(empty, {
    action: "save",
    original: null,
    draft: { ...draft, kind: "credits", start: "3650", end, final },
  });

describe("file segment edits", () => {
  it("retains manual work and suppresses the original detection when correcting its timing", () => {
    const file = {
      ...empty,
      segments: [detected, { ...credits, source: "manual" as const, confidence: 1 }],
    };

    expect(
      planSegmentEdit(file, {
        action: "save",
        original: detected,
        draft: { ...draft, seed: true },
      }),
    ).toEqual({
      changes: {
        segments: [credits, { kind: "intro", startMs: 3251, endMs: 46000 }],
        suppressed: [intro],
        seed: true,
      },
    });
    expect(segmentOrigin(detected, false)).toBe("audio · 95%");
    expect(segmentRange(credits)).toBe("1:00:50 – 1:01:40");
    expect(segmentRange({ startMs: 3_251, endMs: 46_000 })).toBe("00:03.251 – 00:46");
  });

  it("formats segment labels, tones, and interval equality consistently", () => {
    expect(sameRange(intro, { ...intro })).toBe(true);
    expect(sameRange(intro, credits)).toBe(false);
    expect(segmentKindLabel(intro)).toBe("Intro");
    expect(segmentKindLabel({ kind: "credits", final: false })).toBe("Credits");
    expect(segmentKindLabel(credits)).toBe("Final credits");
    expect(segmentDotClass("intro")).toBe("bg-segment-intro");
    expect(segmentDotClass("credits")).toBe("bg-segment-credits");
    expect(segmentDotClass("recap")).toBe("bg-text/60");
    expect(kindPillTone("intro")).toContain("text-segment-intro");
    expect(kindPillTone("credits")).toContain("text-segment-credits");
    expect(kindPillTone("preview")).toContain("text-text");
  });

  it("hides and allows a detection independently of the season example", () => {
    const recap = { kind: "recap", startMs: 0, endMs: 3000 } as const;
    const original = { ...recap, source: "chapter" as const, confidence: 1 };
    const file = { ...empty, segments: [manual, original], seed: true };

    expect(planSegmentEdit(file, { action: "remove", original })).toEqual({
      changes: { segments: [intro], suppressed: [recap], seed: true },
    });
    expect(
      planSegmentEdit({ ...file, suppressed: [recap] }, { action: "restore", original: recap }),
    ).toEqual({
      changes: { segments: [intro], suppressed: [], seed: true },
    });
    expect(planSegmentEdit(file, { action: "remove", original: manual })).toEqual({
      changes: { segments: [], suppressed: [], seed: false },
    });
  });

  it("preserves millisecond precision for typed boundaries", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: empty.durationMs - 2001 }), (startMs) => {
        const endMs = startMs + 2001;

        const plan = planSegmentEdit(empty, {
          action: "save",
          original: null,
          draft: { ...draft, start: String(startMs / 1000), end: String(endMs / 1000) },
        });

        expect(plan).toEqual({
          changes: { segments: [{ kind: "intro", startMs, endMs }], suppressed: [], seed: false },
        });
      }),
    );
  });

  it("takes the end of final credits from the file and protects a following scene", () => {
    expect(saveCredits(true, "")).toEqual({
      changes: { segments: [credits], suppressed: [], seed: false },
    });
    expect(saveCredits(false, "3700")).toHaveProperty("error");
    expect(saveCredits(false, "3690")).toEqual({
      changes: {
        segments: [{ ...credits, final: false, endMs: 3_690_000 }],
        suppressed: [],
        seed: false,
      },
    });
  });

  it("parses both mm:ss / h:mm:ss timecodes and decimal seconds", () => {
    expect(parseSegmentMs("06:08")).toBe(368_000);
    expect(parseSegmentMs("6:08")).toBe(368_000);
    expect(parseSegmentMs("29:04.500")).toBe(1_744_500);
    expect(parseSegmentMs("1:02:15")).toBe(3_735_000);
    expect(parseSegmentMs("0:03.251")).toBe(3_251);
    expect(parseSegmentMs("3.251")).toBe(3_251);
    expect(parseSegmentMs("12")).toBe(12_000);
    expect(parseSegmentMs("1744")).toBe(1_744_000);
    expect(parseSegmentMs("06:60")).toBeNull();
    expect(parseSegmentMs("1:60:00")).toBeNull();
    expect(parseSegmentMs("06:08.1234")).toBeNull();

    expect(formatSegmentInput(0)).toBe("00:00");
    expect(formatSegmentInput(3_251)).toBe("00:03.251");
    expect(formatSegmentInput(368_000)).toBe("06:08");
    expect(formatSegmentInput(1_744_000)).toBe("29:04");
    expect(formatSegmentInput(3_725_000)).toBe("1:02:05");
    expect(formatSegmentInput(3_725_250)).toBe("1:02:05.25");

    expect(
      planSegmentEdit(empty, {
        action: "save",
        original: null,
        draft: { ...draft, start: "06:08", end: "06:47.5" },
      }),
    ).toEqual({
      changes: {
        segments: [{ kind: "intro", startMs: 368_000, endMs: 407_500 }],
        suppressed: [],
        seed: false,
      },
    });
  });

  it("rejects out-of-range, ambiguous, overlapping and unmatchable drafts", () => {
    for (const start of ["", "-0.5", "1e1", "3.4449", "44", "46", "47"]) {
      expect(
        planSegmentEdit(empty, { action: "save", original: null, draft: { ...draft, start } }),
      ).toHaveProperty("error");
    }

    expect(
      planSegmentEdit(
        { ...empty, segments: [manual] },
        { action: "save", original: null, draft: { ...draft, kind: "preview" } },
      ),
    ).toHaveProperty("error");

    for (const end of ["11", "601"]) {
      expect(
        planSegmentEdit(empty, {
          action: "save",
          original: null,
          draft: { ...draft, seed: true, end },
        }),
      ).toHaveProperty("error");
    }
  });
});
