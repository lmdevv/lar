import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { showMonths } from "./months";
import type { ShownMonths } from "./months";
import {
  after,
  anyOrder,
  collection,
  edited,
  happenings,
  inOrder,
  photo,
  shares,
  worldFrom,
} from "./testing/collections";

const idsIn = ({ blocks }: ShownMonths): ReadonlyArray<string> =>
  blocks.flatMap(({ tiles }) => tiles.map(({ id }) => id));

const JULY = {
  month: "2024-07",
  tiles: ["c", "b", "a"].map((id, index) =>
    photo({ id, takenAt: Date.UTC(2024, 6, 20) - index * 1000 }),
  ),
};

const JUNE = { month: "2024-06", tiles: [photo({ id: "m", takenAt: Date.UTC(2024, 5, 20) })] };

describe("the months a client shows", () => {
  it("are all that is loaded, and the same objects while a month does not change", () => {
    fc.assert(
      fc.property(collection, shares, anyOrder, happenings, (whole, loaded, order, story) => {
        let world = worldFrom(inOrder(whole, order), loaded, order);
        let shown = showMonths(world);

        for (const [index, happening] of story.entries()) {
          const next = after(world, happening, index);
          const now = showMonths(next, shown);

          expect(idsIn(now)).toEqual(
            next.months.flatMap(({ month }) =>
              (next.tiles.get(month)?.tiles ?? []).map(({ id }) => id),
            ),
          );

          for (const block of now.blocks) {
            const { month, count } = block;
            const had = shown.blocks.find((each) => each.month === month);
            const isSame = world.tiles.get(month) === next.tiles.get(month);

            if (isSame && had?.from.count === count) expect(block).toBe(had);
          }

          world = next;
          shown = now;
        }
      }),
    );
  });

  it("keep out the photos that arrive while a person selects, until that ends", () => {
    const world = worldFrom([JULY, JUNE], [1, 1]);
    const before = showMonths(world);
    const tile = photo({ id: "new", takenAt: Date.UTC(2024, 6, 25) });
    const later = edited(world, [{ kind: "add", tile }]);
    const during = showMonths({ ...later, picking: true }, before);

    expect(idsIn(during)).toEqual(["c", "b", "a", "m"]);
    expect(during.blocks[0]).toMatchObject({ count: 3, loaded: 4, done: true });
    expect(showMonths({ ...later, picking: true }, during).blocks[0]).toBe(during.blocks[0]);
    expect(idsIn(showMonths(later, during))).toEqual(["new", "c", "b", "a", "m"]);
  });

  it("keep them out of the months that hold still alone, until each no longer does", () => {
    const world = worldFrom([JULY, JUNE], [1, 1]);

    const later = edited(world, [
      { kind: "add", tile: photo({ id: "july", takenAt: Date.UTC(2024, 6, 25) }) },
      { kind: "add", tile: photo({ id: "june", takenAt: Date.UTC(2024, 5, 25) }) },
    ]);

    const during = showMonths(
      { ...later, still: { first: "2024-07", last: "2024-07" } },
      showMonths(world),
    );

    expect(idsIn(during)).toEqual(["c", "b", "a", "june", "m"]);

    const then = showMonths({ ...later, still: { first: "2024-06", last: "2024-06" } }, during);

    expect(idsIn(then)).toEqual(["july", "c", "b", "a", "june", "m"]);
    expect(then.blocks[1]).toBe(during.blocks[1]);
  });

  it("leave out a month that comes to be between those that hold still, until they don't", () => {
    const MAY = { month: "2024-05", tiles: [photo({ id: "may", takenAt: Date.UTC(2024, 4, 2) })] };
    const world = worldFrom([JULY, MAY], [1, 1]);
    const still = { first: "2024-07", last: "2024-05" };
    const tile = photo({ id: "new", takenAt: Date.UTC(2024, 5, 25) });
    const later = edited(world, [{ kind: "add", tile }]);
    const during = showMonths({ ...later, still }, showMonths(world));

    expect(during.blocks.map(({ month }) => month)).toEqual(["2024-07", "2024-05"]);
    expect(during.heldOut.map(({ month }) => month)).toEqual(["2024-06"]);

    expect(showMonths({ ...later, still }, during)).toEqual(during);

    expect(showMonths(later, during).blocks.map(({ month }) => month)).toEqual([
      "2024-07",
      "2024-06",
      "2024-05",
    ]);
  });

  it("leave out a month that has only such photos, and still tell of it", () => {
    const world = worldFrom([JULY, JUNE], [1, 1]);
    const tile = photo({ id: "new", takenAt: Date.UTC(2024, 5, 25) });

    const later = edited(world, [
      { kind: "add", tile },
      { kind: "remove", month: "2024-06", id: "m" },
    ]);

    const during = showMonths({ ...later, picking: true }, showMonths(world));

    expect(during.blocks.map(({ month }) => month)).toEqual(["2024-07"]);
    expect(during.heldOut).toMatchObject([{ month: "2024-06", count: 0, loaded: 1 }]);
    expect(idsIn(showMonths(later, during))).toEqual(["c", "b", "a", "new"]);
  });
});
