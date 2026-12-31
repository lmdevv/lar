import { topOfPlace } from "@lar-media/photos-core/places";
import {
  bucketsOf,
  collection,
  loadedShares,
  pageWidth,
  share,
  shares,
} from "@lar-media/photos-core/testing/collections";
import { alongTrack, placeAlong, trackOf, yearMarks } from "@lar-media/photos-core/track";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { layoutTimeline } from "./layout";

const track = fc
  .record({ whole: collection, loaded: shares, width: pageWidth })
  .map(({ whole, loaded, width }) => {
    const months = bucketsOf(whole);
    const layout = layoutTimeline({ months, tiles: loadedShares(whole, loaded), width });

    return trackOf(layout, Math.max(0, layout.height - 800));
  })
  .filter(({ reach }) => reach > 0);

describe("the date scrubber's track", () => {
  it("shows the thumb where the finger is after a jump there", () => {
    fc.assert(
      fc.property(track, share, (given, at) => {
        const place = placeAlong(given, at);

        if (place === null) throw new Error("A track with months has a place everywhere");

        const top = topOfPlace(given.layout, place);

        // The page scrolls by whole pixels, which on a short page are long steps for the thumb.
        expect(at).toBeGreaterThanOrEqual(alongTrack(given, top - 1));
        expect(at).toBeLessThanOrEqual(alongTrack(given, top + 1));
      }),
    );
  });

  it("goes down the timeline as the finger goes down the track", () => {
    fc.assert(
      fc.property(track, share, share, (given, one, other) => {
        const [high, low] = [one, other]
          .toSorted((a, b) => a - b)
          .map((at) => {
            const place = placeAlong(given, at);

            return place === null ? 0 : topOfPlace(given.layout, place);
          });

        expect(low).toBeGreaterThanOrEqual(high ?? 0);
      }),
    );
  });

  it("gives a month of three photos beside one of thousands room to land on", () => {
    const months = [
      { month: "2024-08", count: 90_000 },
      { month: "2024-07", count: 3 },
      { month: "2024-06", count: 90_000 },
    ];

    const layout = layoutTimeline({ months, tiles: new Map(), width: 1200 });
    const { starts } = trackOf(layout, layout.height - 800);

    expect((starts[2] ?? 0) - (starts[1] ?? 0)).toBeGreaterThan(0.1);
  });

  it("writes years newest first, never closer than asked", () => {
    fc.assert(
      fc.property(track, share, (given, apart) => {
        const marks = yearMarks(given, apart);

        for (const [index, mark] of marks.entries()) {
          const before = marks[index - 1];

          if (before !== undefined) {
            expect(Number(mark.year)).toBeLessThan(Number(before.year));
            expect(mark.along - before.along).toBeGreaterThanOrEqual(apart);
          }
        }
      }),
    );
  });
});
