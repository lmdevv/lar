import { v } from "convex/values";
import type { Infer } from "convex/values";

import { register } from "../../commands/photos/trash";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { paginate } from "../core/lib/paginate";
import { isSuspended } from "../core/permissions/policy";
import { nullable } from "../movies/validators";
import { ownVault } from "./access";
import { BEFORE_ALL, stretchBelow } from "./stretch";
import type { Span } from "./stretch";
import { RUN_WAIT_MS, agedBy, goesOn, livedBy, trashClockOf } from "./trashClock";
import type { TrashState } from "./trashClock";
import {
  DROPPED_MAX,
  askForTrashRun,
  dropPhotos,
  latestTrashState,
  markEmptied,
  noteTrashRun,
  noteTrashTime,
  trashStateOf,
  trashedUpTo,
} from "./write";

/**
 * Deletes for good what is in the trash (ADR 0032): what its owner emptied, and what has been there
 * for 30 days. Each vault has batches of its own, one after the other, so no trash waits for a
 * fuller one to be done.
 *
 * These photos may be the only copies there are. So no batch is told which photos to delete: each
 * finds them on the trash's own index and deletes them, or marks them `purging`, in one
 * transaction. A photo that was taken out by then, however that was, is not there to be found.
 */

/** Between two batches of a vault in the daily run, which nobody waits for. */
const PACE_MS = 250;

/** Photos of a stretch, when there are more: a few batches, since each search for one costs reads. */
const STRETCH_LEAST = 5 * DROPPED_MAX;

/** Vaults one call starts. */
const VAULTS_PAGE = 100;

/** Where a vault's batches stand, from the photos trashed last to the first. */
export const trashStep = v.object({
  vaultId: v.id("photoVaults"),
  /** The daily run it belongs to, or null for the batches that empty the trash for its owner. */
  run: nullable(v.string()),
  /** The batches are done with what was trashed after this; null before the first. */
  through: nullable(v.number()),
  /** Where the stretch of the trash that ends at `through` begins; null to find one. */
  after: nullable(v.number()),
});

type TrashStep = Infer<typeof trashStep>;

/** The first batch of a vault for a run, or for its owner. */
const firstStep = (vaultId: Id<"photoVaults">, run: string | null): TrashStep => ({
  vaultId,
  run,
  through: null,
  after: null,
});

/**
 * The latest `trashedAt` this batch may delete, or null for none. Only the daily run deletes what
 * is there for 30 days, and not for someone who is suspended, who cannot open their trash.
 */
const dueBy = async (
  db: DatabaseReader,
  state: TrashState,
  vault: Doc<"photoVaults">,
  run: string | null,
): Promise<number | null> => {
  const clock = trashClockOf(state, vault);

  const aged =
    run === null || isSuspended(await db.get(vault.ownerId))
      ? null
      : agedBy(clock, livedBy(state, Date.now()));

  const due = Math.max(aged ?? -Infinity, clock.emptiedAt ?? -Infinity);

  return Number.isFinite(due) ? due : null;
};

/** Reads the photos of a vault's trash that were put there in a span, the last ones first. */
const trashedIn =
  (db: DatabaseReader, vaultId: Id<"photoVaults">) =>
  ({ after, through }: Span, count: number): Promise<ReadonlyArray<Doc<"photos">>> =>
    db
      .query("photos")
      .withIndex("by_place_shelf_trashed", (q) =>
        q
          .eq("place", vaultId)
          .eq("shelf", "trash")
          .gt("trashedAt", after)
          .lte("trashedAt", through),
      )
      .order("desc")
      .take(count);

const trashedAt = (photo: Doc<"photos">): number =>
  photo.shelf === "trash" ? photo.trashedAt : BEFORE_ALL;

/** The counts of a vault's trash: one row for each month there is a photo of. */
const trashMonths = (db: DatabaseReader, vaultId: Id<"photoVaults">) =>
  db
    .query("photoMonths")
    .withIndex("by_place_shelf_month", (q) => q.eq("place", vaultId).eq("shelf", "trash"));

/** Photos of a vault that an earlier batch, of anything that deletes photos, left `purging`. */
const leftPurging = (
  db: DatabaseReader,
  vaultId: Id<"photoVaults">,
): Promise<ReadonlyArray<Doc<"photos">>> =>
  db
    .query("photos")
    .withIndex("by_place_shelf_taken", (q) => q.eq("place", vaultId).eq("shelf", "purging"))
    .take(DROPPED_MAX);

/**
 * Runs one batch, up to `DROPPED_MAX` photos, and answers the next, or null once nothing is left.
 * It reads everything it decides by again, so it may be run again, or late, or beside another.
 */
export const purgeTrashStep = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  step: TrashStep,
): Promise<TrashStep | null> => {
  const { vaultId, run } = step;
  const state = await latestTrashState(ctx.db);

  if (state === null || !goesOn(state, run, Date.now())) return null;

  const vault = await ctx.db.get(vaultId);

  if (vault === null) return null;

  const left = await leftPurging(ctx.db, vaultId);

  if (left.length > 0) {
    await dropPhotos(ctx, left);

    return step;
  }

  const due = await dueBy(ctx.db, state, vault, run);

  if (due === null || (await trashMonths(ctx.db, vaultId).first()) === null) return null;

  const through = Math.min(step.through ?? due, due);
  const newest = trashedIn(ctx.db, vaultId);

  const { rows, after } =
    step.after === null
      ? await stretchBelow(through, { enough: STRETCH_LEAST, newest, timeOf: trashedAt })
      : { rows: await newest({ after: step.after, through }, DROPPED_MAX), after: step.after };

  await dropPhotos(ctx, rows.slice(0, DROPPED_MAX));

  // A full batch may leave some of its stretch, so the next looks into the same one again.
  if (rows.length >= DROPPED_MAX) return { ...step, through, after };

  const next = { ...step, through: after, after: null };

  // After the last stretch one more batch looks for photos this one left `purging`.
  if (rows.length > 0) return next;

  return after === BEFORE_ALL ? null : purgeTrashStep(ctx, next);
};

/** One batch of a vault's trash after another. */
export const purge = internalMutation({
  args: trashStep,
  returns: v.null(),
  handler: async (ctx, step) => {
    const next = await purgeTrashStep(ctx, step);

    if (next !== null) {
      await ctx.scheduler.runAfter(
        next.run === null ? 0 : PACE_MS,
        internal.photos.trash.purge,
        next,
      );
    }

    return null;
  },
});

/** Starts the batches of every vault for a run, a page of vaults at a time. */
export const vaults = internalMutation({
  args: { run: v.string(), cursor: nullable(v.string()) },
  returns: v.null(),
  handler: async (ctx, { run, cursor }) => {
    const state = await latestTrashState(ctx.db);

    if (state === null || !goesOn(state, run, Date.now())) return null;

    await noteTrashRun(ctx);

    const found = await paginate(
      ctx.db,
      { table: "photoVaults", index: "by_owner" },
      { numItems: VAULTS_PAGE, cursor },
    );

    await Promise.all(
      found.page.map(({ _id }) =>
        ctx.scheduler.runAfter(0, internal.photos.trash.purge, firstStep(_id, run)),
      ),
    );

    if (!found.isDone) {
      await ctx.scheduler.runAfter(0, internal.photos.trash.vaults, {
        run,
        cursor: found.continueCursor,
      });
    }

    return null;
  },
});

/**
 * Asks for the day's run, which the next hourly note begins. The run also goes on with what an
 * earlier one, or an emptying, that stopped left behind, as every batch finds its photos anew.
 */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await askForTrashRun(ctx);

    return null;
  },
});

/**
 * Notes that the server is up, as only that time counts in the trash, and schedules itself for an
 * hour later. `lived` is what the clock said when this call was scheduled. It also begins
 * the run that was asked for, whose first batches wait for `RUN_WAIT_MS`.
 */
export const noteTime = internalMutation({
  args: { lived: v.number() },
  returns: v.null(),
  handler: async (ctx, { lived }) => {
    const run = crypto.randomUUID();
    const { run: current } = await noteTrashTime(ctx, { lived, run });

    if (current === run) {
      await ctx.scheduler.runAfter(RUN_WAIT_MS, internal.photos.trash.vaults, {
        run,
        cursor: null,
      });
    }

    return null;
  },
});

/** How many photos are in a vault's trash. */
const countTrash = async (db: DatabaseReader, vaultId: Id<"photoVaults">): Promise<number> =>
  (await trashMonths(db, vaultId).collect()).reduce((sum, { count }) => sum + count, 0);

/** The most photos put in a trash since its owner was asked that an emptying counts and leaves. */
const LATER_MAX = 1000;

const CHANGED =
  "Your trash changed since you looked, so nothing was deleted. Look again, then empty it";

/** What an emptying takes, and whether anything stays that was put there later. */
interface Taken {
  readonly photos: number;
  readonly isAll: boolean;
}

/**
 * What is in a trash up to a moment that `get` told of. Every photo put there since has a later
 * time, unless the trash's time started anew after the look, as with a restored backup. A moment
 * earlier than that start tells nothing, and the call is refused. The start can also be the earlier
 * of the two (`restoredAt`), and then the call takes what was there by that moment.
 */
const takenAsOf = async (
  db: DatabaseReader,
  vaultId: Id<"photoVaults">,
  asOf: number,
): Promise<Taken> => {
  const [all, later, { from }] = await Promise.all([
    countTrash(db, vaultId),
    trashedIn(db, vaultId)({ after: asOf, through: Infinity }, LATER_MAX + 1),
    trashStateOf(db),
  ]);

  const taken = { photos: all - later.length, isAll: later.length === 0 };
  const isKnown = asOf >= from && later.length <= LATER_MAX;

  return taken.photos === 0 || isKnown ? taken : fail("conflict", CHANGED);
};

export const { get, empty } = register({
  get: async (ctx, _args, caller) => {
    const vault = await ownVault(ctx.db, caller, "view");
    const photos = vault === null ? 0 : await countTrash(ctx.db, vault._id);

    if (vault === null || photos === 0) return { photos: 0, asOf: null };

    const [last, { from }] = await Promise.all([trashedUpTo(ctx.db, vault), trashStateOf(ctx.db)]);

    return { photos, asOf: Math.max(last, from) };
  },
  empty: async (ctx, { confirm, asOf }, caller) => {
    if (!confirm) {
      return fail(
        "invalid_args",
        "Confirm that you want everything in your trash deleted for good",
      );
    }

    const vault = await ownVault(ctx.db, caller, "edit");

    if (vault === null) return { photos: 0 };

    const { photos, isAll } =
      asOf === undefined
        ? { photos: await countTrash(ctx.db, vault._id), isAll: true }
        : await takenAsOf(ctx.db, vault._id, asOf);

    if (photos === 0) return { photos: 0 };

    // With nothing put there since the look, the mark is of now, which counts also when this call
    // starts the clock anew. A time earlier than that start marks nothing, so the call is refused.
    await markEmptied(ctx, vault, isAll ? undefined : asOf);

    if (!isAll && asOf !== undefined && asOf < (await trashStateOf(ctx.db)).from) {
      return fail("conflict", CHANGED);
    }

    await ctx.scheduler.runAfter(0, internal.photos.trash.purge, firstStep(vault._id, null));

    return { photos };
  },
});
