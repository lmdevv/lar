import type { PaginationOptions } from "convex/server";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { internal } from "../../convex/_generated/api";
import { COUNTER_SHARDS } from "../../convex/core/lib/counters";
import { PAGE_ROWS_MAX } from "../../convex/core/lib/paginate";
import { logMark, runFunction, usageSince } from "../admin";
import { coreStackFromEnvFile } from "../stack-env";
import type { CoreStack } from "../stack-env";

const stack = coreStackFromEnvFile();

const Page = Schema.Struct({
  page: Schema.Array(Schema.Struct({ position: Schema.Finite })),
  isDone: Schema.Boolean,
  continueCursor: Schema.String,
  splitCursor: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pageStatus: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["SplitRecommended", "SplitRequired"])),
  ),
});

const freshGroup = (label: string): string => `${label}-${Math.random().toString(36).slice(2, 8)}`;

const countOf = async (core: CoreStack, group: string): Promise<number> =>
  runFunction(core, internal.core.limitsProbe.count, { group }, Schema.Finite);

/** The read limits a caller may add to a page's options. */
type Limits = Pick<PaginationOptions, "maximumRowsRead" | "maximumBytesRead">;

interface PagedThrough {
  readonly positions: ReadonlyArray<number>;
  /** How many rows each page held, in order. */
  readonly sizes: ReadonlyArray<number>;
}

const pageThrough = async (
  core: CoreStack,
  group: string,
  numItems: number,
  limits: Limits = {},
  cursor: string | null = null,
  soFar: PagedThrough = { positions: [], sizes: [] },
): Promise<PagedThrough> => {
  const result = await runFunction(
    core,
    internal.core.limitsProbe.page,
    { group, paginationOpts: { numItems, cursor, ...limits } },
    Page,
  );

  const next = {
    positions: [...soFar.positions, ...result.page.map((row) => row.position)],
    sizes: [...soFar.sizes, result.page.length],
  };

  return result.isDone
    ? next
    : pageThrough(core, group, numItems, limits, result.continueCursor, next);
};

const range = (length: number): ReadonlyArray<number> => Array.from({ length }, (_, n) => n);

describe.skipIf(stack === undefined)("core limits", { timeout: 120_000 }, () => {
  it("pages through every row once and reads no more than one page per call", async () => {
    if (stack === undefined) return;

    const group = freshGroup("pages");

    await runFunction(
      stack,
      internal.core.limitsProbe.seed,
      { group, from: 0, rows: 250 },
      Schema.Null,
    );

    const mark = await logMark(stack);
    const { positions, sizes } = await pageThrough(stack, group, 25);

    const reads = (await usageSince(stack, mark, internal.core.limitsProbe.page, sizes.length)).map(
      (call) => call.reads,
    );

    expect(positions).toEqual(range(250));
    expect(Math.max(...reads)).toBeLessThanOrEqual(25);
  });

  it("counts none of a group's rows once clear deleted them", async () => {
    if (stack === undefined) return;

    const group = freshGroup("clear");

    await runFunction(
      stack,
      internal.core.limitsProbe.seed,
      { group, from: 0, rows: 30 },
      Schema.Null,
    );

    expect(await countOf(stack, group)).toBe(30);

    await runFunction(
      stack,
      internal.core.limitsProbe.clear,
      { groupPrefix: group, cursor: null },
      Schema.Struct({ continueCursor: Schema.String, isDone: Schema.Boolean }),
    );

    expect(await pageThrough(stack, group, 25)).toEqual({ positions: [], sizes: [0] });
    expect(await countOf(stack, group)).toBe(0);
  });

  it("holds a page to the most rows a page may hold, whatever the caller asks", async () => {
    if (stack === undefined) return;

    const group = freshGroup("cap");

    await runFunction(
      stack,
      internal.core.limitsProbe.seed,
      { group, from: 0, rows: PAGE_ROWS_MAX + 500 },
      Schema.Null,
    );

    const mark = await logMark(stack);

    const first = await runFunction(
      stack,
      internal.core.limitsProbe.page,
      { group, paginationOpts: { numItems: 50_000, cursor: null } },
      Page,
    );

    const reads = (await usageSince(stack, mark, internal.core.limitsProbe.page, 1)).map(
      (call) => call.reads,
    );

    expect(first.page).toHaveLength(PAGE_ROWS_MAX);
    expect(first.isDone).toBe(false);
    expect(Math.max(...reads)).toBeLessThanOrEqual(PAGE_ROWS_MAX);
  });

  it.each([1, 2, 10])("splits a pinned page with a row budget of %i", async (rows) => {
    if (stack === undefined) return;

    const group = freshGroup("pinned");
    const probe = internal.core.limitsProbe;

    await runFunction(stack, probe.seed, { group, from: 0, rows: 50 }, Schema.Null);

    const initial = await runFunction(
      stack,
      probe.page,
      { group, paginationOpts: { cursor: null, numItems: 40 } },
      Page,
    );

    const mark = await logMark(stack);

    const readPinned = async (
      cursor: string | null,
      endCursor: string,
    ): Promise<ReadonlyArray<number>> => {
      const page = await runFunction(
        stack,
        probe.page,
        {
          group,
          rows,
          paginationOpts: { cursor, endCursor, numItems: 5 },
        },
        Page,
      );

      expect(page.page.length).toBeLessThanOrEqual(rows);

      if (page.pageStatus !== "SplitRequired") return page.page.map(({ position }) => position);

      const split = page.splitCursor;

      if (split === undefined || split === null || split === cursor || split === endCursor) {
        throw new Error("A pinned page needs an interior split cursor");
      }

      return [...(await readPinned(cursor, split)), ...(await readPinned(split, endCursor))];
    };

    expect(await readPinned(null, initial.continueCursor)).toEqual(range(40));

    const usage = await usageSince(stack, mark, probe.page, 1);

    // Convex charges the read that detects overflow. The smallest caps need a one-row split probe.
    const maxReads = rows <= 2 ? rows + 2 : rows + 1;

    expect(Math.max(...usage.map((call) => call.reads))).toBeLessThanOrEqual(maxReads);
  });

  // Convex fails a call whose read limits are not whole numbers of at least 1; the core bounds a
  // caller's limits first, so a page with any of them still reads.
  it.each<readonly [string, Limits, number]>([
    ["no rows", { maximumRowsRead: 0 }, 1],
    ["a negative count of rows", { maximumRowsRead: -3 }, 1],
    ["a fraction of a row", { maximumRowsRead: 0.5 }, 1],
    ["a fractional count of rows", { maximumRowsRead: 2.5 }, 2],
    ["rows that are not a number", { maximumRowsRead: Number.NaN }, 5],
    ["endless rows", { maximumRowsRead: Number.POSITIVE_INFINITY }, 5],
    ["more rows than a page may hold", { maximumRowsRead: 1e12 }, 5],
    ["no bytes", { maximumBytesRead: 0 }, 1],
    ["a negative count of bytes", { maximumBytesRead: -1 }, 1],
    ["a fraction of a byte", { maximumBytesRead: 0.5 }, 1],
    ["bytes that are not a number", { maximumBytesRead: Number.NaN }, 5],
    ["endless bytes", { maximumBytesRead: Number.POSITIVE_INFINITY }, 5],
    ["more bytes than a whole number holds", { maximumBytesRead: 1e300 }, 5],
  ])(
    "pages through every row once when the caller asks to read %s",
    async (_name, limits, most) => {
      if (stack === undefined) return;

      const group = freshGroup("limits");

      await runFunction(
        stack,
        internal.core.limitsProbe.seed,
        { group, from: 0, rows: 12 },
        Schema.Null,
      );

      const { positions, sizes } = await pageThrough(stack, group, 5, limits);

      expect(positions).toEqual(range(12));
      expect(Math.max(...sizes)).toBe(most);
    },
  );

  it("reads a total from a few counter documents, however large the set", async () => {
    if (stack === undefined) return;

    const group = freshGroup("total");

    expect(await countOf(stack, group)).toBe(0);

    await runFunction(
      stack,
      internal.core.limitsProbe.seed,
      { group, from: 0, rows: 1000 },
      Schema.Null,
    );
    await runFunction(
      stack,
      internal.core.limitsProbe.seed,
      { group, from: 1000, rows: 200 },
      Schema.Null,
    );

    const mark = await logMark(stack);
    const total = await countOf(stack, group);

    const reads = (await usageSince(stack, mark, internal.core.limitsProbe.count, 1)).map(
      (call) => call.reads,
    );

    expect(total).toBe(1200);
    expect(Math.max(...reads)).toBeLessThanOrEqual(COUNTER_SHARDS);
  });

  it("counts every one of 20 concurrent adds to one counter", async () => {
    if (stack === undefined) return;

    const group = freshGroup("race");

    await Promise.all(
      range(20).map((position) =>
        runFunction(stack, internal.core.limitsProbe.add, { group, position }, Schema.Null),
      ),
    );

    const { positions } = await pageThrough(stack, group, 100);

    expect(await countOf(stack, group)).toBe(20);
    expect(positions).toEqual(range(20));
  });
});
