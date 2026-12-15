import {
  makeFunctionReference,
  paginationOptsValidator,
  paginationResultValidator,
} from "convex/server";
import type { PaginationResult } from "convex/server";
import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { incrementCounter, readCounter } from "./lib/counters";
import { PAGE_ROWS_MAX, paginate, paginateAtMost } from "./lib/paginate";

/** Most rows one `seed` call adds, inside the 16,000 documents one call may write (ADR 0013). */
const SEED_ROWS_MAX = 8000;

const counterName = (group: string): string => `limitsProbe:${group}`;

const probeRow = v.object({
  _id: v.id("limitsProbeRows"),
  _creationTime: v.number(),
  group: v.string(),
  position: v.number(),
});

export const seed = internalMutation({
  args: { group: v.string(), from: v.number(), rows: v.number() },
  returns: v.null(),
  handler: async (ctx, { group, from, rows }) => {
    if (!Number.isSafeInteger(rows) || rows < 1 || rows > SEED_ROWS_MAX) {
      throw new Error(`seed adds 1 to ${SEED_ROWS_MAX} rows; got ${rows}`);
    }

    await Promise.all(
      Array.from({ length: rows }, (_, offset) =>
        ctx.db.insert("limitsProbeRows", { group, position: from + offset }),
      ),
    );

    await incrementCounter(ctx.db, counterName(group), rows);

    return null;
  },
});

/** `seed` as an action can call it, with `rows` as text too, which `seed`'s validator refuses. */
const seedLoosely = makeFunctionReference<
  "mutation",
  { group: string; from: number; rows: number | string },
  null
>("core/limitsProbe:seed");

/** Runs `seed` from an action, so a failure or a refused argument happens inside the action. */
export const seedFromAction = internalAction({
  args: { group: v.string(), from: v.number(), rows: v.union(v.number(), v.string()) },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => ctx.runMutation(seedLoosely, args),
});

/** Schedules `seedFromAction` to run at once, so it and the `seed` it runs fail or crawl unseen. */
export const seedLater = internalMutation({
  args: { group: v.string(), from: v.number(), rows: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    await ctx.scheduler.runAfter(0, internal.core.limitsProbe.seedFromAction, args);

    return null;
  },
});

export const add = internalMutation({
  args: { group: v.string(), position: v.number() },
  returns: v.null(),
  handler: async (ctx, { group, position }) => {
    await ctx.db.insert("limitsProbeRows", { group, position });
    await incrementCounter(ctx.db, counterName(group), 1);

    return null;
  },
});

const CLEAR_ROWS_MAX = 1000;

export const clear = internalMutation({
  args: { groupPrefix: v.string(), cursor: v.union(v.string(), v.null()) },
  returns: v.object({ continueCursor: v.string(), isDone: v.boolean() }),
  handler: async (ctx, { groupPrefix, cursor }) => {
    const page = await paginate(
      ctx.db,
      {
        table: "limitsProbeRows",
        index: "by_group_position",
        range: (q) => q.gte("group", groupPrefix).lt("group", `${groupPrefix}\uffff`),
      },
      { cursor, numItems: CLEAR_ROWS_MAX },
    );

    await Promise.all(page.page.map((row) => ctx.db.delete("limitsProbeRows", row._id)));

    const removed = page.page.reduce(
      (groups, row) => groups.set(row.group, (groups.get(row.group) ?? 0) + 1),
      new Map<string, number>(),
    );

    await Promise.all(
      [...removed].map(([group, rows]) => incrementCounter(ctx.db, counterName(group), -rows)),
    );

    return { continueCursor: page.continueCursor, isDone: page.isDone };
  },
});

export const count = internalQuery({
  args: { group: v.string() },
  returns: v.number(),
  handler: (ctx, { group }) => readCounter(ctx.db, counterName(group)),
});

export const page = internalQuery({
  args: {
    group: v.string(),
    paginationOpts: paginationOptsValidator,
    rows: v.optional(v.number()),
  },
  returns: paginationResultValidator(probeRow),
  handler: (
    ctx,
    { group, paginationOpts, rows },
  ): Promise<PaginationResult<Doc<"limitsProbeRows">>> =>
    paginateAtMost(
      ctx,
      {
        table: "limitsProbeRows",
        index: "by_group_position",
        where: [["group", group]],
      },
      paginationOpts,
      rows ?? PAGE_ROWS_MAX,
    ),
});
