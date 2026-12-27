import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { anyOrder, collection, inOrder } from "@/timeline/collections.testing";
import { isBefore } from "@/timeline/tile";
import type { MonthTiles, Tile } from "@/timeline/tile";

import { monthOf, neighborsOf } from "./neighbors";

const bucketsOf = (whole: ReadonlyArray<{ month: string; tiles: ReadonlyArray<Tile> }>) =>
  whole.map(({ month, tiles }) => ({ month, count: tiles.length }));

const tileAt = (id: string, takenAt: number): Tile => ({
  id,
  takenAt,
  tie: id,
  inVault: true,
  lent: false,
  goesAt: null,
  kind: "photo",
  width: 1,
  height: 1,
  durationMs: null,
  live: false,
  blur: null,
  favorite: false,
  state: "ready",
  thumb: null,
  preview: null,
});

describe("the photos beside one", () => {
  it("finds them by loading what it asks for, though the photo itself is gone", () => {
    fc.assert(
      fc.property(
        collection,
        anyOrder,
        fc.nat(),
        fc.boolean(),
        fc.integer({ min: 1, max: 20 }),
        fc.array(fc.nat(), { maxLength: 8 }),
        (made, order, pick, gone, page, passed) => {
          const whole = inOrder(made, order);
          const all = whole.flatMap(({ tiles }) => tiles);
          const at = all[pick % all.length];

          if (at === undefined) return;

          const except = new Set(passed.flatMap((number) => all[number % all.length]?.id ?? []));

          const kept = whole
            .map(({ month, tiles }) => ({
              month,
              tiles: tiles.filter((tile) => !gone || tile !== at),
            }))
            .filter(({ tiles }) => tiles.length > 0);

          const loaded = new Map<string, MonthTiles>();
          let found = neighborsOf(bucketsOf(kept), loaded, order, at, except);
          let rounds = 0;

          while ((found.before === undefined || found.after === undefined) && rounds < 1000) {
            for (const { month, count } of found.wants) {
              const tiles = kept.find((each) => each.month === month)?.tiles ?? [];
              const had = loaded.get(month)?.tiles.length ?? 0;
              const have = had < count ? had + page : had;

              loaded.set(month, { tiles: tiles.slice(0, have), done: have >= tiles.length });
            }

            found = neighborsOf(bucketsOf(kept), loaded, order, at, except);
            rounds += 1;
          }

          const rest = kept
            .flatMap(({ tiles }) => tiles)
            .filter((tile) => tile !== at && !except.has(tile.id));

          expect(found.after).toBe(rest.find((tile) => isBefore(order, at, tile)) ?? null);
          expect(found.before).toBe(rest.findLast((tile) => isBefore(order, tile, at)) ?? null);
        },
      ),
    );
  });

  it("asks for more of a month that holds as many as it was counted to, and is not done", () => {
    const later = tileAt("b", Date.UTC(2024, 6, 2));

    const { before, wants } = neighborsOf(
      [{ month: "2024-07", count: 1 }],
      new Map([["2024-07", { tiles: [later], done: false }]]),
      "newest",
      tileAt("a", Date.UTC(2024, 6, 1)),
      new Set(),
    );

    expect(before).toBeUndefined();
    expect(wants).toContainEqual({ month: "2024-07", count: 2 });
  });

  it("asks for nothing past the photos beside it", () => {
    const july = [3, 2, 1].map((day) => tileAt(`july${day}`, Date.UTC(2024, 6, day)));
    const [, middle] = july;

    if (middle === undefined) throw new Error("There is a middle one");

    const months = [
      { month: "2024-08", count: 500 },
      { month: "2024-07", count: 900 },
      { month: "2024-06", count: 500 },
    ];

    const { wants } = neighborsOf(
      months,
      new Map([[monthOf(middle), { tiles: july, done: false }]]),
      "newest",
      middle,
      new Set(),
    );

    expect(new Set(wants.map(({ month, count }) => `${month} ${count}`))).toEqual(
      new Set(["2024-07 3"]),
    );
  });
});
