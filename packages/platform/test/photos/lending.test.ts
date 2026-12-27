import { describe, expect, it } from "vitest";

import { COVER_STEPS_MS } from "../../convex/photos/lending";

/** Photos the list of albums looks at for the cover of each, on a full page. */
const LOOKS = 20;

/**
 * How many entries the search for a cover asks SQLite for, which reads all it is asked for, in an
 * album with a photo every `gapMs` of which the newest `LOOKS` are hidden.
 */
const askedFor = (gapMs: number): number => {
  const within = COVER_STEPS_MS.map((step) => Math.min(Math.floor(step / gapMs) + 1, 10_000));

  return within.find((count) => count >= LOOKS) ?? 10_000;
};

describe("the search for an album's cover", () => {
  it.each([
    ["a tenth of a second", 100],
    ["a second", 1000],
    ["a minute", 60_000],
    ["an hour", 3_600_000],
    ["a day", 86_400_000],
  ])("asks for few photos when there is one every %s", (_, gapMs) => {
    expect(askedFor(gapMs)).toBeLessThan(LOOKS * 30);
  });
});
