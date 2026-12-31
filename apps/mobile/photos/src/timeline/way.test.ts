import {
  collection,
  loadedWhole,
  photo,
  portion,
  shares,
  worldFrom,
} from "@lar-media/photos-core/testing/collections";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { nextView } from "./view";
import type { View } from "./view";
import { reachOf, wayThrough } from "./way";

/** An iPhone's room, with three photos in a row. */
const ROOM = { ruling: { width: 390, columns: 3, heading: 52 }, height: 844, bar: 100, foot: 83 };

const viewOf = (world: ReturnType<typeof worldFrom>, height = ROOM.height): View => {
  const view = nextView(null, {
    kind: "changed",
    given: { ...ROOM, height, months: world.months, tiles: world.tiles },
    seen: { at: 0, move: -1, jumps: 0, isHeard: false },
  });

  if (view === null) throw new Error("A measured screen has a view");

  return view;
};

const wayOf = (view: View) => wayThrough(view.grid, reachOf(view));

/** A library of `count` photos, all of one month. */
const libraryOf = (count: number) =>
  worldFrom(
    count === 0
      ? []
      : [
          {
            month: "2026-12",
            tiles: Array.from({ length: count }, (_, index) =>
              photo({ id: `${index}`, takenAt: Date.UTC(2026, 11, 28) - index }),
            ),
          },
        ],
    [1],
  );

describe("the date scrubber's way", () => {
  it.each([0, 1, 3, 12])("is none for a library of %i photos, all on the screen", (count) => {
    expect(wayOf(viewOf(libraryOf(count)))).toBeNull();
  });

  it("is none for a library that fills the screen exactly, and is there from any more on", () => {
    const { grid } = viewOf(libraryOf(12));
    const filled = grid.height + ROOM.bar + ROOM.foot;

    expect(wayOf(viewOf(libraryOf(12), filled))).toBeNull();
    expect(wayOf(viewOf(libraryOf(12), filled - 1))).toMatchObject({
      tops: [0, 1],
      alongs: [0, 1],
    });
  });

  it("has two ends at least and goes only forth, as the thumb's place is read from it", () => {
    fc.assert(
      fc.property(collection, shares, portion, (whole, loaded, part) => {
        const world = loadedWhole(worldFrom(whole, loaded));
        const { grid } = viewOf(world);
        const way = wayOf(viewOf(world, 200 + part * grid.height));

        if (way === null) return;

        const { tops, alongs } = way;

        expect(tops.length).toBeGreaterThan(1);
        expect(alongs).toHaveLength(tops.length);
        expect([alongs[0], alongs.at(-1)]).toEqual([0, 1]);

        for (const [index, top] of tops.slice(1).entries()) {
          expect(top).toBeGreaterThan(tops[index] ?? 0);
          expect(alongs[index + 1]).toBeGreaterThanOrEqual(alongs[index] ?? 0);
        }
      }),
    );
  });
});
