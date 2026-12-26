import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { agentsSwitchedOff, changeGuestAccess } from "./guests/model";
import { KINDS } from "./jobs/kinds";
import { applyEvent } from "./jobs/store";
import { inOrder } from "./lib/inOrder";
import { paginate } from "./lib/paginate";
import { dropSession } from "./sessions";
import { noteRestore } from "../photos/write";

/**
 * Running jobs one call reads: one more than a snapshot can hold, since a kind's cap bounds its
 * running jobs, so the page that holds them all also finds the end and schedules no later call. A
 * job keeps at most `JOB_TEXT_MAX` characters of message, so each row is a few KiB, and reading
 * each twice to rewrite it stays far inside the 16 MiB a call may read.
 */
const JOBS_PER_CALL = KINDS.reduce((sum, def) => sum + def.cap, 1);

/**
 * Sessions one call ends. Each costs a read, a delete, and a scheduled deletion of its refresh
 * tokens (`dropSession`), so a session that gathered thousands of them costs this call nothing more.
 */
const SESSIONS_PER_CALL = 100;

const RESTORED_BACKUP = "Restored from this backup";

const restoredEnd = (job: Doc<"jobs">) =>
  job.payload.kind === "server.backup"
    ? ({ outcome: "succeed", message: RESTORED_BACKUP } as const)
    : ({ outcome: "requeue" } as const);

const settlePage = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  before: number,
  cursor: string | null,
): Promise<number> => {
  const page = await paginate(
    ctx.db,
    { table: "jobs", index: "by_status", range: (q) => q.eq("status", "running") },
    { numItems: JOBS_PER_CALL, cursor },
  );

  const caught = page.page.filter((job) => job.status === "running" && job.claimedAt < before);

  await inOrder(caught, (job) => applyEvent(ctx, job, { type: "restored", end: restoredEnd(job) }));

  if (!page.isDone) {
    await ctx.scheduler.runAfter(0, internal.core.maintenance.settleRestoredJobsFrom, {
      before,
      cursor: page.continueCursor,
    });
  }

  return caught.length;
};

const endPage = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  before: number,
  cursor: string | null,
): Promise<number> => {
  const page = await paginate(
    ctx.db,
    {
      table: "authSessions",
      index: "by_creation_time",
      range: (q) => q.lt("_creationTime", before),
    },
    { numItems: SESSIONS_PER_CALL, cursor },
  );

  await Promise.all(page.page.map((session) => dropSession(ctx, session._id)));

  if (!page.isDone) {
    await ctx.scheduler.runAfter(0, internal.core.maintenance.endSessionsFrom, {
      before,
      cursor: page.continueCursor,
    });
  }

  return page.page.length;
};

const pageArgs = { before: v.number(), cursor: v.string() };

/**
 * Settles the jobs a restored snapshot caught mid-run, for the restore procedure, right after
 * `convex import` and before `endAllSessions` (ADR 0010): `convex run
 * core/maintenance:settleRestoredJobs '{}'` with the core's admin key. The snapshot was taken while
 * its own backup job ran, and other jobs may have been running too. A running `server.backup` job
 * succeeds, since the archive being restored is its result; every other running job goes back to
 * the queue at once with no strike, instead of waiting for its lease to lapse, since the worker
 * that held it moved on. Queued jobs stay. It also has every photo in a trash start its 30 days
 * anew, since people may have rescued some after the snapshot (ADR 0032). Answers how many jobs the
 * first page settled; later pages run as scheduled calls. `before`, when the import started, leaves
 * alone a job a live worker claimed from the restored queue after it.
 */
export const settleRestoredJobs = internalMutation({
  args: { before: v.optional(v.number()) },
  returns: v.object({ settled: v.number() }),
  handler: async (ctx, { before }) => {
    await noteRestore(ctx);

    return { settled: await settlePage(ctx, before ?? Date.now(), null) };
  },
});

/** A later page of `settleRestoredJobs`. */
export const settleRestoredJobsFrom = internalMutation({
  args: pageArgs,
  returns: v.null(),
  handler: async (ctx, { before, cursor }) => {
    await settlePage(ctx, before, cursor);

    return null;
  },
});

/**
 * Ends every session and turns agents from the internet off, for the restore procedure, after
 * `settleRestoredJobs`: `convex run core/maintenance:endAllSessions '{}'` with the core's admin key.
 * A restored snapshot carries the sessions and refresh tokens it was taken with, ones signed out
 * since included, and they keep working until ended, so everyone signs in again. It also carries
 * the agents setting and every key's internet switch as they were; turning the setting off ends
 * those switches (`agentsSwitchedOff`), so the guest address serves `/mcp` to no key until an admin
 * turns the setting on and each owner switches their key again. Both happen in the call that ends
 * the first page of sessions, so the restore, which fails when this call does, never reports
 * success with either left as the snapshot had it. API keys and device grants stay: the media
 * server signs in again with its key, and an app exchanges its device's grant again. Answers how
 * many sessions the first page ended; later pages run as scheduled calls. `before`, when the import
 * started, leaves alone a session opened after it.
 */
export const endAllSessions = internalMutation({
  args: { before: v.optional(v.number()) },
  returns: v.object({ ended: v.number() }),
  handler: async (ctx, { before }) => {
    await changeGuestAccess(ctx.db, agentsSwitchedOff);

    return { ended: await endPage(ctx, before ?? Date.now(), null) };
  },
});

/** A later page of `endAllSessions`. */
export const endSessionsFrom = internalMutation({
  args: pageArgs,
  returns: v.null(),
  handler: async (ctx, { before, cursor }) => {
    await endPage(ctx, before, cursor);

    return null;
  },
});
