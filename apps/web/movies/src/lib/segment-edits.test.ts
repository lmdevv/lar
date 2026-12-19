import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { planSegmentEdit, segmentOrigin, segmentRange } from "./segment-edits";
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
    expect(segmentRange(credits)).toBe("1:00:50.000 – 1:01:40.000");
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
