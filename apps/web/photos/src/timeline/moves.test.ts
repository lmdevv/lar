import {
  after,
  anyOrder,
  collection,
  edited,
  happenings,
  inOrder,
  loadedWhole,
  photo,
  pickFrom,
  portion,
  shares,
  worldFrom,
} from "@lar-media/photos-core/testing/collections";
import type { World } from "@lar-media/photos-core/testing/collections";
import type { Spot } from "@lar-media/photos-core/tile";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { layoutTimeline } from "./layout";
import type { TimelineLayout } from "./layout";
import { followPhoto, stepFrom } from "./moves";

const WIDTH = 1200;

const layoutOf = ({ months, order, tiles }: World, previous: TimelineLayout | null = null) =>
  layoutTimeline({ months, order, tiles, width: WIDTH }, previous);

/** Any collection in either order, with a share of each month loaded. */
const anyWorld = fc
  .tuple(collection, shares, anyOrder)
  .map(([whole, loaded, order]) => worldFrom(inOrder(whole, order), loaded, order));

/** Every photo loaded in a layout, in order. */
const loadedIn = (layout: TimelineLayout): ReadonlyArray<Spot> =>
  layout.blocks.flatMap(({ month, tiles }) => tiles.map(({ id }) => ({ month, id })));

describe("the arrow keys", () => {
  it("go through every photo in order, and back", () => {
    fc.assert(
      fc.property(anyWorld, (whole) => {
        const layout = layoutOf(loadedWhole(whole));
        const spots = loadedIn(layout).map(({ month, id }) => ({ month, id }));

        for (const [index, spot] of spots.entries()) {
          expect(stepFrom(layout, spot, "right")).toEqual(spots[index + 1] ?? null);
          expect(stepFrom(layout, spot, "left")).toEqual(spots[index - 1] ?? null);
        }
      }),
      { numRuns: 30 },
    );
  });

  it("go down a row at a time to the last one", () => {
    fc.assert(
      fc.property(anyWorld, (whole) => {
        const layout = layoutOf(loadedWhole(whole));
        const rows = layout.blocks.reduce((sum, block) => sum + block.rows.length, 0);
        const [first] = loadedIn(layout);
        let spot = first === undefined ? null : { month: first.month, id: first.id };
        let steps = 0;

        while (spot !== null) {
          const next = stepFrom(layout, spot, "down");

          spot = next === null ? null : { month: next.month, id: next.id };
          steps += 1;
        }

        expect(steps).toBe(rows);
      }),
    );
  });

  it("stop where the photos are not loaded", () => {
    fc.assert(
      fc.property(anyWorld, (made) => {
        const layout = layoutOf(made);

        for (const { month, rows, tiles, done } of layout.blocks) {
          const last = rows.at(-1);
          const end = last === undefined ? undefined : tiles[last.first + last.boxes.length - 1];

          if (!done && end !== undefined) {
            expect(stepFrom(layout, { month, id: end.id }, "right")).toBeNull();
            expect(stepFrom(layout, { month, id: end.id }, "down")).toBeNull();
          }
        }
      }),
    );
  });
});

describe("the photo with the focus", () => {
  it("stays the same one while it is there, and gives way to a neighbor once it is gone", () => {
    fc.assert(
      fc.property(anyWorld, portion, happenings, (made, one, story) => {
        let world = loadedWhole(made);
        let layout = layoutOf(world);
        const first = pickFrom(loadedIn(layout), one);

        if (first === undefined) return;

        let spot = { month: first.month, id: first.id };

        for (const [index, happening] of story.entries()) {
          // Every photo stays loaded, as the months beside the focus are.
          world = loadedWhole(after(world, happening, index));

          const now = layoutOf(world, layout);
          const order = loadedIn(layout).map(({ id }) => id);
          const here = new Set(loadedIn(now).map(({ id }) => id));
          const next = followPhoto(layout, now, spot);

          if (here.size === 0) return;

          if (next === null) throw new Error("The focus is on no photo");

          expect(here.has(next.id)).toBe(true);

          if (here.has(spot.id)) expect(next.id).toBe(spot.id);
          else {
            // Nothing that was between the two is still there.
            const [from, to] = [order.indexOf(spot.id), order.indexOf(next.id)];
            const between = order.slice(Math.min(from, to) + 1, Math.max(from, to));

            if (to !== -1) expect(between.filter((id) => here.has(id))).toEqual([]);
          }

          spot = next;
          layout = now;
        }
      }),
    );
  });

  it("waits for a photo whose month is not loaded", () => {
    const world = worldFrom(
      [
        {
          month: "2024-07",
          tiles: ["b", "a"].map((id, index) =>
            photo({ id, takenAt: Date.UTC(2024, 6, 20) + index }),
          ),
        },
      ],
      [1],
    );

    const unloaded = edited(world, [{ kind: "unload", month: "2024-07" }]);
    const spot = { month: "2024-07", id: "b" };

    expect(followPhoto(layoutOf(world), layoutOf(unloaded), spot)).toBeNull();
  });
});
