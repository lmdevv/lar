import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { classifyChapters } from "./segment-chapters";

const chapter = (title: string | null, startMs: number, endMs: number) => ({
  title,
  startMs,
  endMs,
});

const duration = 1_500_000;

describe("named chapters", () => {
  it("matches folded, numbered, and full-width labels and preserves the file's cuts", () => {
    const chapters = [
      chapter("Précédemment…", 0, 60_000),
      chapter("Cold open", 60_000, 110_000),
      chapter("【０３】 ＯＰ１", 110_000, 200_000),
      chapter("Werbepause", 710_000, 775_000),
      chapter("ＥＤ", 1_300_000, 1_390_000),
      chapter("次回予告", 1_390_000, 1_430_000),
      chapter("Créditos finais", 1_430_000, duration),
    ];

    const common = { source: "chapter", confidence: 0.95 };

    expect(classifyChapters(chapters, duration)).toEqual([
      { ...common, kind: "recap", startMs: 0, endMs: 60_000 },
      { ...common, kind: "intro", startMs: 110_000, endMs: 200_000 },
      { ...common, kind: "commercial", startMs: 710_000, endMs: 775_000 },
      { ...common, kind: "credits", startMs: 1_300_000, endMs: 1_390_000, final: false },
      { ...common, kind: "preview", startMs: 1_390_000, endMs: 1_430_000 },
      { ...common, kind: "credits", startMs: 1_430_000, endMs: duration, final: true },
    ]);
  });

  it.each([
    ["Chapter 01 - Opening Credits", "intro"],
    ["Vorspann", "intro"],
    ["オープニング", "intro"],
    ["片頭曲", "intro"],
    ["전회", undefined],
    ["지난 이야기", "recap"],
    ["В предыдущих сериях", "recap"],
    ["RESUMEN", "recap"],
    ["CM 2", "commercial"],
  ])("reads %s as a whole label", (name, kind) => {
    expect(classifyChapters([chapter(name, 0, 90_000)], duration)[0]?.kind).toEqual(kind);
  });

  it("leaves scenes, combined chapters, and misplaced or implausible titles alone", () => {
    const chapters = [
      chapter("Opening Night", 0, 60_000),
      chapter("OP + Part A", 60_000, 120_000),
      chapter("Credits", 120_000, 150_000),
      chapter("Intro", 150_000, 460_000),
      chapter("Preview", 460_000, 500_000),
      chapter("CM", 500_000, 500_500),
      chapter("Recap", 910_000, 950_000),
      chapter("Intro", 1_100_000, 1_180_000),
      chapter("The End", 1_180_000, 1_280_000),
      chapter("Credits & Stinger", 1_280_000, 1_400_000),
      chapter("Post-Credits Scene", 1_400_000, duration),
    ];

    expect(classifyChapters(chapters, duration)).toEqual([]);
  });

  it("leaves footage after a credit roll playable even without a named scene", () => {
    const credits = chapter("End credits", 1_250_000, 1_400_000);

    expect(classifyChapters([credits], duration)).toMatchObject([{ final: false }]);
    expect(classifyChapters([credits], credits.endMs + 500)).toMatchObject([{ final: true }]);

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100_000 }), (tail) => {
        const after = chapter(null, credits.endMs, credits.endMs + tail);

        expect(classifyChapters([credits, after], after.endMs)).toMatchObject([
          { endMs: credits.endMs, final: false },
        ]);
      }),
    );
  });

  it("rejects an invalid chapter table as a whole", () => {
    const intro = chapter("Intro", 100_000, 190_000);

    for (const invalid of [
      chapter(null, 0, 90_000),
      chapter(null, 180_000, 300_000),
      chapter(null, 190_000, 190_000),
      chapter(null, 200_000, 199_000),
      chapter(null, 200_000, duration + 1),
      chapter(null, Number.NaN, duration),
      chapter(null, 190_000, Number.POSITIVE_INFINITY),
    ]) {
      expect(classifyChapters([intro, invalid], duration)).toEqual([]);
    }

    expect(classifyChapters([intro], Number.NaN)).toEqual([]);
    expect(classifyChapters([chapter("Intro", -1, 90_000)], duration)).toEqual([]);
  });
});
