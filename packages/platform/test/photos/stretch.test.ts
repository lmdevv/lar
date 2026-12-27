import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { BEFORE_ALL, stretchBelow } from "../../convex/photos/stretch";
import type { Span } from "../../convex/photos/stretch";

/** An index on a time that notes how many rows each read of it has to load. */
const indexOf = (times: ReadonlyArray<number>) => {
  const reads: Array<number> = [];

  return {
    reads,
    newest: async ({ after, through }: Span, count: number) => {
      const rows = times.filter((time) => time > after && time <= through);

      reads.push(rows.length);

      return rows.toSorted((a, b) => b - a).slice(0, count);
    },
  };
};

type Index = ReturnType<typeof indexOf>;

const below = (index: Index, through: number, enough = 500) =>
  stretchBelow(through, { enough, newest: index.newest, timeOf: (time) => time });

/** Every stretch from `through` down, with the rows its range holds. */
const stretches = async (
  index: Index,
  times: ReadonlyArray<number>,
  through: number,
): Promise<ReadonlyArray<ReadonlyArray<number>>> => {
  const { after } = await below(index, through);
  const rows = times.filter((time) => time > after && time <= through);

  return after === BEFORE_ALL ? [rows] : [rows, ...(await stretches(index, times, after))];
};

/** Now, in 2026. */
const NOW = 1_767_225_600_000;

describe("the stretches of an index", () => {
  it("hold every row up to where they start, each in one of them", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: NOW }), { maxLength: 200 }),
        fc.integer({ min: 0, max: NOW }),
        async (times, through) => {
          const all = await stretches(indexOf(times), times, through);

          expect(all.flat().toSorted((a, b) => a - b)).toEqual(
            times.filter((time) => time <= through).toSorted((a, b) => a - b),
          );
        },
      ),
    );
  });

  it("are a few hundred rows, found with short reads though many are behind a gap", async () => {
    // As the files of 50,000 photos, deleted within 17 minutes an hour ago.
    const times = Array.from({ length: 100_000 }, (_, n) => NOW - 4_600_000 + n * 10);
    const index = indexOf(times);
    const all = await stretches(index, times, NOW);

    expect(Math.max(...all.map((rows) => rows.length))).toBeLessThanOrEqual(600);
    expect(Math.max(...index.reads)).toBeLessThan(45_000);
    expect(index.reads.filter((rows) => rows > 2000)).toHaveLength(1);
    expect(index.reads.length).toBeLessThan(1500);
  });

  it("keep rows of one time together", async () => {
    const times = [...Array.from({ length: 2500 }, () => NOW - 5), NOW - 6];
    const { rows, after } = await below(indexOf(times), NOW);

    expect([rows.length, after]).toEqual([100, NOW - 6]);
  });

  it("find nothing in few reads, down to the first time there is", async () => {
    const index = indexOf([]);

    expect(await below(index, NOW)).toEqual({ rows: [], after: BEFORE_ALL });
    expect(index.reads.length).toBeLessThan(180);
    expect(await below(index, BEFORE_ALL)).toEqual({ rows: [], after: BEFORE_ALL });
  });

  it("have what is at the first time there can be, wherever they start", async () => {
    const index = indexOf([0]);

    expect(await below(index, NOW)).toEqual({ rows: [0], after: BEFORE_ALL });
    expect(await below(index, 0)).toEqual({ rows: [0], after: BEFORE_ALL });
  });

  it("go on past the first rows there are, until they have enough", async () => {
    const times = [NOW, ...Array.from({ length: 80 }, () => NOW - 1500), NOW - 2500, NOW - 9000];

    expect((await below(indexOf(times), NOW, 82)).rows).toHaveLength(82);
    expect((await below(indexOf(times), NOW, 1)).rows).toEqual([NOW]);
  });
});
