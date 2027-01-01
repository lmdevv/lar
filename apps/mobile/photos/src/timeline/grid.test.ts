import { collection, share, shares, worldFrom } from "@lar-media/photos-core/testing/collections";
import type { World } from "@lar-media/photos-core/testing/collections";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  GAP,
  cellAt,
  cornerOf,
  cornerOfPhoto,
  layoutGrid,
  runBetween,
  sideOf,
  stepOf,
  tileAt,
  wantsBetween,
} from "./grid";
import type { Grid, Ruling } from "./grid";

const ruling: fc.Arbitrary<Ruling> = fc.record({
  width: fc.integer({ min: 320, max: 1400 }),
  columns: fc.integer({ min: 2, max: 16 }),
  heading: fc.integer({ min: 40, max: 90 }),
});

const world = fc
  .record({ whole: collection, loaded: shares })
  .map(({ whole, loaded }) => worldFrom(whole, loaded));

const gridOf = ({ months, tiles }: World, given: Ruling, last: Grid | null = null): Grid =>
  layoutGrid({ months, tiles }, given, last);

const squaresOf = ({ blocks, ruling: given }: Grid) =>
  blocks.flatMap((block) =>
    Array.from({ length: block.count }, (_, index) => {
      const { left, top } = cornerOf(index, given);

      return { month: block.month, index, left, top: block.top + top };
    }),
  );

describe("the timeline's grid", () => {
  it("fills the width edge to edge with every photo of every month, whatever is loaded", () => {
    fc.assert(
      fc.property(world, ruling, (given, size) => {
        const grid = gridOf(given, size);
        const side = sideOf(size);

        expect(side * size.columns + GAP * (size.columns - 1)).toBeCloseTo(size.width, 6);

        expect(squaresOf(grid).length).toBe(
          given.months.reduce((sum, { count }) => sum + count, 0),
        );

        for (const block of grid.blocks) {
          const last = cornerOf(block.count - 1, size);

          expect(last.left + side).toBeLessThanOrEqual(size.width + 1e-6);
          expect(last.top + side + GAP).toBeCloseTo(block.height, 6);
        }

        expect(grid.blocks.map(({ top }) => top)).toEqual(
          grid.blocks.map((_, at) =>
            grid.blocks.slice(0, at).reduce((sum, { height }) => sum + height, 0),
          ),
        );
      }),
    );
  });

  it("finds the photo at any point of its square", () => {
    fc.assert(
      fc.property(world, ruling, share, share, share, (given, size, which, across, down) => {
        const grid = gridOf(given, size);
        const squares = squaresOf(grid);
        const one = squares[Math.floor(which * (squares.length - 1))];
        const inside = (part: number): number => 0.01 + part * (sideOf(size) - 0.02);

        if (one === undefined) throw new Error("A grid has photos");

        expect(cellAt(grid, one.left + inside(across), one.top + inside(down))).toEqual({
          month: one.month,
          index: one.index,
        });
      }),
    );
  });

  it("finds the loaded photo at any point of its square, and the square of a photo", () => {
    fc.assert(
      fc.property(world, ruling, share, share, share, (given, size, which, across, down) => {
        const grid = gridOf(given, size);

        const loaded = grid.blocks.flatMap(({ month, tiles }) =>
          tiles.map(({ id }) => ({ id, month })),
        );

        const one = loaded[Math.floor(which * (loaded.length - 1))];
        const inside = (part: number): number => 0.01 + part * (sideOf(size) - 0.02);

        if (one === undefined) return;

        const corner = cornerOfPhoto(grid, one);

        expect(corner).not.toBeNull();

        const { left, top } = corner ?? { left: 0, top: 0 };

        expect(tileAt(grid, left + inside(across), top + inside(down))?.id).toBe(one.id);
        expect(cornerOfPhoto(grid, { ...one, id: "elsewhere" })).toBeNull();
      }),
    );
  });

  it("finds no photo on a month's heading, past the last one, or where none is loaded", () => {
    fc.assert(
      fc.property(world, ruling, share, share, (given, size, across, which) => {
        const grid = gridOf(given, size);
        const x = across * size.width;

        for (const { month, top, count, tiles } of grid.blocks) {
          expect(tileAt(grid, x, top + 1)).toBeNull();

          const index = tiles.length + Math.floor(which * (count + size.columns - tiles.length));
          const { left, top: down } = cornerOf(index, size);
          const at = cellAt(grid, left + 1, top + down + 1);

          if (at?.month === month) expect(tileAt(grid, left + 1, top + down + 1)).toBeNull();
        }

        expect(tileAt(grid, x, -1)).toBeNull();
        expect(tileAt(grid, x, grid.height + 1)).toBeNull();
      }),
    );
  });

  it("draws every photo between two places, and no row that is not", () => {
    fc.assert(
      fc.property(world, ruling, share, share, (given, size, one, other) => {
        const grid = gridOf(given, size);
        const from = Math.min(one, other) * grid.height;
        const to = Math.max(one, other) * grid.height;

        for (const block of grid.blocks) {
          const { start, end } = runBetween(block, size, from, to);

          for (const { index, top } of squaresOf({ ...grid, blocks: [block] })) {
            const isIn = top < to && top + sideOf(size) > from;
            const isDrawn = index >= start && index < end;

            if (isIn) expect(isDrawn).toBe(true);

            if (isDrawn) {
              expect(top - stepOf(size)).toBeLessThan(to);
              expect(top + 2 * stepOf(size)).toBeGreaterThan(from);
            }
          }
        }
      }),
    );
  });

  it("asks for more than is loaded exactly while a photo there is missing", () => {
    fc.assert(
      fc.property(world, ruling, share, (given, size, at) => {
        const grid = gridOf(given, size);
        const from = at * grid.height;
        const wants = wantsBetween(grid, from, from + 900);

        for (const { month, count } of wants) {
          const block = grid.blocks.find((each) => each.month === month);

          if (block === undefined) throw new Error("It asks only for months there are");

          const { end } = runBetween(block, size, from, from + 900);

          expect(count > block.loaded).toBe(
            !block.done && (block.loaded === 0 || end > block.loaded),
          );
        }
      }),
    );
  });

  it("keeps the same ruling for one of the same size, which every month is drawn by", () => {
    fc.assert(
      fc.property(world, ruling, (given, size) => {
        const grid = gridOf(given, size);

        expect(gridOf(given, { ...size }, grid).ruling).toBe(grid.ruling);
        expect(gridOf(given, { ...size, heading: size.heading + 1 }, grid).ruling.heading).toBe(
          size.heading + 1,
        );
      }),
    );
  });

  it("keeps a month the same object while neither it nor its place changes", () => {
    fc.assert(
      fc.property(world, ruling, (given, size) => {
        const grid = gridOf(given, size);

        expect(gridOf(given, { ...size }, grid).blocks).toEqual(grid.blocks);

        for (const [at, block] of gridOf(given, { ...size }, grid).blocks.entries()) {
          expect(block).toBe(grid.blocks[at]);
        }
      }),
    );
  });
});
