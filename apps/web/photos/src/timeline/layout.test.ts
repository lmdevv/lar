import {
  bucketsOf,
  collection,
  edited,
  loadedPart,
  loadedShares,
  pageWidth,
  photo,
  shares,
  worldFrom,
} from "@lar-media/photos-core/testing/collections";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { layoutTimeline } from "./layout";
import type { Row, TimelineLayout } from "./layout";
import { rowBottom } from "./viewport";

/** The golden ratio's share: its multiples spread evenly from 0 to 1 and never repeat. */
const GOLDEN = 0.618_034;

const rightEdge = (row: Row): number => {
  const last = row.boxes.at(-1);

  return last === undefined ? 0 : last.left + last.width;
};

const anyLayout = fc
  .record({ months: collection, loaded: shares, width: pageWidth })
  .map((given) => {
    const tiles = loadedShares(given.months, given.loaded);
    const months = bucketsOf(given.months);

    const { width } = given;

    return { months: given.months, width, layout: layoutTimeline({ months, tiles, width }) };
  });

const shot = (id: string, date: string) => photo({ id, takenAt: Date.parse(date) });

const idsOf = (layout: TimelineLayout) =>
  layout.blocks.flatMap(({ tiles }) => tiles.map(({ id }) => id));

describe("the timeline's layout", () => {
  it("fills the width with every row but a month's last", () => {
    fc.assert(
      fc.property(anyLayout, ({ layout, width }) => {
        for (const { rows, done } of layout.blocks) {
          for (const [index, row] of rows.entries()) {
            if (done && index === rows.length - 1)
              expect(rightEdge(row)).toBeLessThanOrEqual(width);
            else expect(rightEdge(row)).toBe(width);
          }
        }
      }),
    );
  });

  it("keeps the photos' order and gives every photo of a loaded month one place", () => {
    fc.assert(
      fc.property(anyLayout, ({ layout }) => {
        for (const { rows, done, tiles } of layout.blocks) {
          let placed = 0;

          for (const row of rows) {
            expect(row.first).toBe(placed);
            expect(row.boxes.length).toBeGreaterThan(0);
            placed += row.boxes.length;
          }

          if (done) expect(placed).toBe(tiles.length);
          else expect(placed).toBeLessThanOrEqual(tiles.length);
        }
      }),
    );
  });

  it("overlaps no photos, rows, or months", () => {
    fc.assert(
      fc.property(anyLayout, ({ layout }) => {
        const { gap } = layout.metrics;

        for (const block of layout.blocks) {
          let bottom = 0;

          for (const row of block.rows) {
            expect(row.top).toBeGreaterThanOrEqual(bottom);
            expect(row.photoTop).toBeGreaterThanOrEqual(row.top);
            expect(row.height).toBeGreaterThan(0);
            bottom = rowBottom(row) + gap;

            for (const [index, box] of row.boxes.entries()) {
              const before = row.boxes[index - 1];

              expect(box.width).toBeGreaterThan(0);

              if (before !== undefined) expect(box.left).toBe(before.left + before.width + gap);
            }
          }

          expect(block.height).toBeGreaterThanOrEqual(bottom);
        }
      }),
    );
  });

  it("is as tall as its months together", () => {
    fc.assert(
      fc.property(anyLayout, ({ layout, months }) => {
        let top = 0;

        for (const block of layout.blocks) {
          expect(block.top).toBe(top);
          top += block.height;
        }

        expect(layout.height).toBe(top);
        expect(layout.count).toBe(months.reduce((sum, { tiles }) => sum + tiles.length, 0));
      }),
    );
  });

  it("never changes a row as more of its month loads", () => {
    fc.assert(
      fc.property(collection, pageWidth, fc.nat(60), ([whole], width, count) => {
        if (whole === undefined) return;

        const months = bucketsOf([whole]);

        const rowsOf = (loaded: number) =>
          layoutTimeline({
            months,
            tiles: new Map([[whole.month, loadedPart(whole, loaded)]]),
            width,
          }).blocks[0]?.rows ?? [];

        const part = rowsOf(Math.min(count, whole.tiles.length - 1));

        expect(rowsOf(whole.tiles.length).slice(0, part.length)).toEqual(part);
      }),
    );
  });

  it("gives the same layout from the one before as from nothing", () => {
    fc.assert(
      fc.property(anyLayout, shares, ({ months, layout, width }, more) => {
        const input = { months: bucketsOf(months), tiles: loadedShares(months, more), width };

        expect(layoutTimeline(input, layout)).toEqual(layoutTimeline(input));
      }),
    );
  });

  it("lays every month out again at another width", () => {
    fc.assert(
      fc.property(collection, shares, pageWidth, pageWidth, (whole, loaded, before, width) => {
        const months = { months: bucketsOf(whole), tiles: loadedShares(whole, loaded) };
        const layout = layoutTimeline({ ...months, width: before });
        const input = { ...months, width };

        expect(layoutTimeline(input, layout)).toEqual(layoutTimeline(input));
      }),
    );
  });

  it("dates each day once, over its first photo", () => {
    fc.assert(
      fc.property(anyLayout, ({ layout }) => {
        for (const { rows, tiles } of layout.blocks) {
          const days = rows.flatMap((row) => row.days.map(({ day }) => day));

          const placed = tiles.slice(
            0,
            rows.reduce((sum, row) => sum + row.boxes.length, 0),
          );

          expect(days).toEqual([
            ...new Set(placed.map(({ takenAt }) => Math.floor(takenAt / 86_400_000))),
          ]);
        }
      }),
    );
  });

  it("estimates a usual month's height within a third", () => {
    const sizes = [
      [4032, 3024],
      [4032, 3024],
      [3024, 4032],
      [1920, 1080],
    ] as const;

    /**
     * `count` photos of the usual mix, about eight on each day with any. The mix never repeats, since
     * a repeating one can make every row of some width the same height.
     */
    const usualMonth = (count: number) => {
      const days = Math.min(28, Math.ceil(count / 8));

      return Array.from({ length: count }, (_, index) => {
        const [width, height] =
          sizes[Math.floor(((index * GOLDEN) % 1) * sizes.length)] ?? sizes[0];

        const day = 28 - Math.floor((index / count) * days);

        return photo({ id: String(index), takenAt: Date.UTC(2024, 6, day, 12), width, height });
      });
    };

    fc.assert(
      fc.property(fc.integer({ min: 300, max: 2000 }), pageWidth, (count, width) => {
        const tiles = usualMonth(count);
        const months = [{ month: "2024-07", count: tiles.length }];
        const guess = layoutTimeline({ months, tiles: new Map(), width }).height;

        const exact = layoutTimeline({
          months,
          tiles: new Map([["2024-07", { tiles, done: true }]]),
          width,
        }).height;

        expect(Math.abs(guess - exact) / exact).toBeLessThan(1 / 3);
      }),
    );
  });

  it("keeps an arrival out while photos are selected, though every photo it came among goes", () => {
    const made = worldFrom(
      [
        { month: "2026-12", tiles: [shot("a", "2026-12-10")] },
        { month: "2026-11", tiles: [shot("only", "2026-11-10")] },
        { month: "2026-10", tiles: [shot("c", "2026-10-10")] },
      ],
      [1, 1, 1],
    );

    const arrived = edited(made, [{ kind: "add", tile: shot("new", "2026-11-12") }]);
    const gone = edited(arrived, [{ kind: "remove", month: "2026-11", id: "only" }]);
    const elsewhere = edited(gone, [{ kind: "add", tile: shot("later", "2026-12-11") }]);

    const shown = [layoutTimeline({ months: made.months, tiles: made.tiles, width: 900 })];

    for (const { months, tiles } of [arrived, gone, elsewhere]) {
      shown.push(layoutTimeline({ months, tiles, width: 900, picking: true }, shown.at(-1)));
    }

    expect(shown.map(idsOf)).toEqual([
      ["a", "only", "c"],
      ["a", "only", "c"],
      ["a", "c"],
      ["a", "c"],
    ]);

    const { months, tiles } = elsewhere;

    expect(idsOf(layoutTimeline({ months, tiles, width: 900 }, shown.at(-1)))).toEqual([
      "later",
      "a",
      "new",
      "c",
    ]);
  });
});
