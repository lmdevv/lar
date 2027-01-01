import { setTimeout as sleep } from "node:timers/promises";

import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { CUT_MARK, JOB_TEXT_MAX, LAPSED_ERROR } from "../../../convex/core/jobs/machine";
import { inOrder } from "../../../convex/core/lib/inOrder";
import { logMark, runFunction, usageSince } from "../../admin";
import { coreStackFromEnvFile } from "../../stack-env";
import type { CoreStack } from "../../stack-env";
import {
  cancel,
  enqueue,
  eventually,
  freshKind,
  freshRun,
  jobOf,
  jobItems,
  server,
  waitForJob,
  waiting,
  worker,
} from "./driver";
import type { Lease, ProbeRunKind } from "./driver";

const stack = coreStackFromEnvFile();

const RELEASE_WITHIN_MS = 30_000;

/**
 * More items than one call may read (32,000), and more left over (20,000) once 16,000 are done
 * than one call may write (16,000).
 */
const ITEMS = 36_000;

const BATCH = 4000;

const only = <Value>(values: ReadonlyArray<Value>): Value => {
  const [value] = values;

  if (value === undefined || values.length !== 1) {
    throw new Error(`Expected one value, got ${values.length}`);
  }

  return value;
};

const claimed = async (claim: Promise<Awaited<ReturnType<ReturnType<typeof worker>["claim"]>>>) => {
  const answer = await claim;

  if (answer.outcome !== "claimed") throw new Error("The worker claimed nothing");

  return answer;
};

const countOf = async (
  core: CoreStack,
  kind: ProbeRunKind,
  status: "queued" | "running",
): Promise<number> =>
  (
    await runFunction(
      core,
      internal.core.jobs.admin.list,
      { kind, status, paginationOpts: { numItems: 20, cursor: null } },
      Schema.Struct({ page: Schema.Array(Schema.Unknown) }),
    )
  ).page.length;

const runningOf = (core: CoreStack, kind: ProbeRunKind): Promise<number> =>
  countOf(core, kind, "running");

const hasItems = (core: CoreStack, jobId: Id<"jobs">): Promise<boolean> =>
  runFunction(core, internal.core.jobs.probe.hasItems, { jobId }, Schema.Boolean);

const claimAll = async (
  w: ReturnType<typeof worker>,
  kinds: ReadonlyArray<ProbeRunKind>,
  leases: ReadonlyArray<Lease> = [],
): Promise<ReadonlyArray<Lease>> => {
  const answer = await w.claim(kinds, 30_000);

  return answer.outcome === "idle" ? leases : claimAll(w, kinds, [...leases, answer.lease]);
};

const drain = async (
  core: CoreStack,
  kinds: ReadonlyArray<ProbeRunKind>,
  workers: number,
): Promise<{ readonly finished: number; readonly peaks: ReadonlyMap<string, number> }> => {
  const holding = new Map<string, Set<Id<"jobs">>>();
  const peaks = new Map<string, number>();

  const work = async (w: ReturnType<typeof worker>, finished: number): Promise<number> => {
    const answer = await w.claim(kinds, 30_000);

    if (answer.outcome === "idle") {
      const queued = await Promise.all(kinds.map((kind) => countOf(core, kind, "queued")));

      if (queued.every((count) => count === 0)) return finished;

      await sleep(25);

      return work(w, finished);
    }

    const { kind } = answer.payload;
    const held = holding.get(kind) ?? new Set<Id<"jobs">>();

    holding.set(kind, held.add(answer.lease.jobId));

    const listed = await runningOf(core, kind);

    peaks.set(kind, Math.max(peaks.get(kind) ?? 0, held.size, listed));
    await w.report(answer.lease);
    held.delete(answer.lease.jobId);
    await w.finish(answer.lease, { outcome: "succeeded" });

    return work(w, finished + 1);
  };

  const counts = await Promise.all(
    Array.from({ length: workers }, (_, n) => work(worker(core, freshRun(`drain-${n}`)), 0)),
  );

  return { finished: counts.reduce((sum, count) => sum + count, 0), peaks };
};

describe.skipIf(stack === undefined)("core jobs, live", { timeout: 180_000 }, () => {
  it("runs a probe job to succeeded", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.wide");

    const jobId = only(await enqueue(stack, "probe.wide", 1));
    const w = worker(stack, "happy");
    const { lease } = await claimed(w.claim(["probe.wide"]));

    expect(await w.report(lease, { progress: { done: 1, total: 1 } })).toMatchObject({
      outcome: "held",
    });
    expect(await w.finish(lease, { outcome: "succeeded" })).toEqual({
      outcome: "settled",
      status: "succeeded",
    });
    expect(await w.finish(lease, { outcome: "succeeded" })).toEqual({
      outcome: "settled",
      status: "succeeded",
    });
    expect(await jobOf(stack, jobId)).toMatchObject({
      status: "succeeded",
      attempts: 1,
      done: 1,
      total: 1,
    });
  });

  // Each claim schedules `lapseIfExpired` at `leaseExpiresAt`; this and the next wait side by side.
  it.concurrent("gives a job whose worker stopped renewing to another worker, and fences the first", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.wide");

    const jobId = only(await enqueue(stack, "probe.wide", 1));
    const a = worker(stack, "stops");
    const b = worker(stack, "takes-over");
    const first = await claimed(a.claim(["probe.wide"]));

    const released = await waitForJob(
      stack,
      jobId,
      (job) => job.status === "queued",
      RELEASE_WITHIN_MS,
    );

    expect(released).toMatchObject({ attempts: 1, error: LAPSED_ERROR });

    const second = await claimed(b.claim(["probe.wide"], 30_000));

    expect(second.lease.attempt).toBe(2);
    expect(await a.report(first.lease)).toEqual({ outcome: "lost" });
    expect(await a.finish(first.lease, { outcome: "succeeded" })).toEqual({ outcome: "lost" });
    expect(await b.finish(second.lease, { outcome: "succeeded" })).toEqual({
      outcome: "settled",
      status: "succeeded",
    });
    expect((await jobOf(stack, jobId)).status).toBe("succeeded");
  });

  it.concurrent("frees every slot when scheduled expiries release all of a kind's lapsed leases", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.capped");

    const jobIds = await enqueue(stack, "probe.capped", 3);
    const gone = worker(stack, "gone");

    await claimed(gone.claim(["probe.capped"]));
    await claimed(gone.claim(["probe.capped"]));

    expect(only(await waiting(stack, ["probe.capped"]))).toMatchObject({ free: 0 });

    await eventually(
      "both lapsed leases released",
      async () => {
        const jobs = await Promise.all(jobIds.map((jobId) => jobOf(stack, jobId)));

        return jobs.every((job) => job.status === "queued") ? true : null;
      },
      RELEASE_WITHIN_MS,
    );

    expect(only(await waiting(stack, ["probe.capped"]))).toEqual({
      kind: "probe.capped",
      free: 2,
      ready: true,
    });

    const back = worker(stack, "back");
    const leases = await claimAll(back, ["probe.capped"]);

    expect(leases).toHaveLength(2);

    await inOrder(leases, (lease) => back.finish(lease, { outcome: "succeeded" }));

    const last = await claimed(back.claim(["probe.capped"]));

    await back.finish(last.lease, { outcome: "succeeded" });

    const statuses = await Promise.all(
      jobIds.map(async (jobId) => (await jobOf(stack, jobId)).status),
    );

    expect(statuses).toEqual(["succeeded", "succeeded", "succeeded"]);
  });

  it("never runs more than 2 of 10 jobs capped at 2, with 5 workers racing", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.capped");
    await enqueue(stack, "probe.capped", 10);

    const w = worker(stack, "capped");
    const claims = await claimAll(w, ["probe.capped"]);

    expect(claims).toHaveLength(2);
    expect(await waiting(stack, ["probe.capped"])).toEqual([
      { kind: "probe.capped", free: 0, ready: false },
    ]);

    await Promise.all(claims.map((lease) => w.finish(lease, { outcome: "succeeded" })));

    const { finished, peaks } = await drain(stack, ["probe.capped"], 5);

    expect(finished).toBe(8);
    expect(peaks.get("probe.capped")).toBeLessThanOrEqual(2);
    expect(await runningOf(stack, "probe.capped")).toBe(0);
  });

  it("keeps each kind's own cap when one worker claims two kinds", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.capped");
    await freshKind(stack, "probe.wide");
    await enqueue(stack, "probe.capped", 10);
    await enqueue(stack, "probe.wide", 10);

    const w = worker(stack, "two-kinds");
    const claims = await claimAll(w, ["probe.capped", "probe.wide"]);

    expect(claims).toHaveLength(6);
    expect(await runningOf(stack, "probe.capped")).toBe(2);
    expect(await runningOf(stack, "probe.wide")).toBe(4);
    expect(await waiting(stack, ["probe.capped", "probe.wide"])).toEqual([
      { kind: "probe.capped", free: 0, ready: false },
      { kind: "probe.wide", free: 0, ready: false },
    ]);

    await Promise.all(claims.map((lease) => w.finish(lease, { outcome: "succeeded" })));

    const { finished, peaks } = await drain(stack, ["probe.capped", "probe.wide"], 8);

    expect(finished).toBe(14);
    expect(peaks.get("probe.capped")).toBeLessThanOrEqual(2);
    expect(peaks.get("probe.wide")).toBeLessThanOrEqual(4);
    expect(await runningOf(stack, "probe.wide")).toBe(0);
  });

  it("ends a canceled running job canceled at its worker's next call", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.wide");

    const [runningId, queuedId] = await enqueue(stack, "probe.wide", 2);

    if (runningId === undefined || queuedId === undefined) throw new Error("Two jobs were queued");

    const w = worker(stack, "canceled");
    const { lease } = await claimed(w.claim(["probe.wide"], 30_000));

    expect(lease.jobId).toBe(runningId);
    expect(await cancel(stack, runningId)).toEqual({ outcome: "canceling" });
    expect(await jobOf(stack, runningId)).toMatchObject({ status: "running", canceling: true });
    expect(only(await waiting(stack, ["probe.wide"])).free).toBe(3);
    expect(await w.report(lease)).toEqual({ outcome: "canceled" });
    expect(await w.report(lease)).toEqual({ outcome: "canceled" });
    expect(await jobOf(stack, runningId)).toMatchObject({ status: "canceled", canceling: false });

    expect(await cancel(stack, queuedId)).toEqual({ outcome: "finished", status: "canceled" });
    expect(await cancel(stack, queuedId)).toEqual({ outcome: "finished", status: "canceled" });
    expect(only(await waiting(stack, ["probe.wide"]))).toMatchObject({ free: 4, ready: false });
  });

  it("frees a canceled job's slot at once when its worker hears of the cancel from items", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.items");

    const [first, second, third] = await enqueue(stack, "probe.items", 3);

    if (first === undefined || second === undefined || third === undefined) {
      throw new Error("Three jobs were queued");
    }

    const a = worker(stack, "hears-from-items");
    const b = worker(stack, "takes-the-slot");
    const leases = await claimAll(a, ["probe.items"]);

    expect(leases.map((lease) => lease.jobId)).toEqual([first, second]);

    const [heard, kept] = leases;

    if (heard === undefined || kept === undefined) throw new Error("Two jobs were claimed");

    expect(await cancel(stack, first)).toEqual({ outcome: "canceling" });
    expect(await a.items(heard, 0, 10)).toEqual({ outcome: "canceled" });

    const taken = await claimed(b.claim(["probe.items"], 30_000));

    expect(taken.lease.jobId).toBe(third);
    expect(await jobOf(stack, first)).toMatchObject({ status: "canceled", canceling: false });

    const end = { outcome: "failed", error: "The test is over", retry: false } as const;

    expect(await a.finish(kept, end)).toEqual({ outcome: "settled", status: "failed" });
    expect(await b.finish(taken.lease, end)).toEqual({ outcome: "settled", status: "failed" });
  });

  it("fails a job after three failed attempts", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.wide");

    const jobId = only(await enqueue(stack, "probe.wide", 1));
    const w = worker(stack, "fails");

    const statuses = await inOrder([1, 2, 3], async () => {
      const { lease } = await claimed(w.claim(["probe.wide"]));

      return w.finish(lease, { outcome: "failed", error: "boom", retry: true });
    });

    expect(statuses).toEqual([
      { outcome: "settled", status: "queued" },
      { outcome: "settled", status: "queued" },
      { outcome: "settled", status: "failed" },
    ]);
    expect(await jobOf(stack, jobId)).toMatchObject({
      status: "failed",
      attempts: 3,
      error: "boom",
    });
    expect(await w.claim(["probe.wide"])).toEqual({ outcome: "idle" });
  });

  it("stores a 1 MiB error cut to 4,096 characters with its mark, and settles the finish", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.wide");

    const jobId = only(await enqueue(stack, "probe.wide", 1));
    const w = worker(stack, "loud");
    const { lease } = await claimed(w.claim(["probe.wide"]));

    expect(
      await w.finish(lease, { outcome: "failed", error: "e".repeat(1024 * 1024), retry: false }),
    ).toEqual({ outcome: "settled", status: "failed" });
    expect(await jobOf(stack, jobId)).toMatchObject({
      status: "failed",
      error: `${"e".repeat(JOB_TEXT_MAX - CUT_MARK.length)}${CUT_MARK}`,
    });
  });

  it("succeeds a sealed item job once every item is done", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.items");

    const jobId = only(await enqueue(stack, "probe.items", 1));
    const w = worker(stack, "items-small");
    const { lease } = await claimed(w.claim(["probe.items"]));

    await w.report(lease, { append: { from: 0, items: jobItems(0, 10), sealed: true } });

    expect(await w.items(lease, 4, 3)).toEqual({
      outcome: "held",
      items: [4, 5, 6].map((n) => ({ seq: n, item: { kind: "probe.items", n } })),
    });
    expect(await w.finish(lease, { outcome: "succeeded" })).toMatchObject({
      outcome: "unfinished",
    });

    await w.report(lease, { through: 10 });

    expect(await w.finish(lease, { outcome: "succeeded" })).toEqual({
      outcome: "settled",
      status: "succeeded",
    });
    expect(await jobOf(stack, jobId)).toMatchObject({ status: "succeeded", done: 10, total: 10 });
    expect(await hasItems(stack, jobId)).toBe(false);
  });

  it("runs a 36,000-item job without any call writing more than 16,000 documents", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.items");

    const jobId = only(await enqueue(stack, "probe.items", 1));
    const w = worker(stack, "items-large");
    const mark = await logMark(stack);
    const { lease } = await claimed(w.claim(["probe.items"], 60_000));
    const froms = Array.from({ length: Math.ceil(ITEMS / BATCH) }, (_, n) => n * BATCH);
    const throughs = [4000, 8000, 12_000, 16_000];

    const appended = await inOrder(froms, (from) => {
      const count = Math.min(BATCH, ITEMS - from);

      return w.report(lease, {
        leaseMs: 60_000,
        append: { from, items: jobItems(from, count), sealed: from + count === ITEMS },
      });
    });

    expect(appended.every((answer) => answer.outcome === "held")).toBe(true);
    expect(
      await w.report(lease, { append: { from: 0, items: jobItems(0, 1), sealed: false } }),
    ).toEqual({ outcome: "outOfOrder", appended: ITEMS });
    expect(
      await inOrder(throughs, (through) => w.report(lease, { leaseMs: 60_000, through })),
    ).toMatchObject(
      throughs.map((through) => ({
        outcome: "held",
        work: { mode: "items", done: through, appended: ITEMS, sealed: true },
      })),
    );
    expect(await w.finish(lease, { outcome: "succeeded" })).toMatchObject({
      outcome: "unfinished",
    });
    expect(await cancel(stack, jobId)).toEqual({ outcome: "canceling" });
    expect(await w.report(lease)).toEqual({ outcome: "canceled" });

    await eventually(
      "the leftover items to be purged",
      async () => ((await hasItems(stack, jobId)) ? null : true),
      60_000,
    );

    const writes = [
      ...(await usageSince(stack, mark, server.report, froms.length + throughs.length + 2)),
      ...(await usageSince(stack, mark, internal.core.jobs.leases.purgeItems, 5)),
    ];

    expect(Math.max(...writes.map((call) => call.writes))).toBeLessThanOrEqual(16_000);
    expect(Math.max(...writes.map((call) => call.writes))).toBeGreaterThanOrEqual(BATCH);
    expect(Math.max(...writes.map((call) => call.reads))).toBeLessThanOrEqual(32_000);
    expect(await jobOf(stack, jobId)).toMatchObject({ status: "canceled", done: 16_000 });
  });

  it("fences lapseIfExpired against renewed, completed, and superseded leases", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.wide");

    const jobId = only(await enqueue(stack, "probe.wide", 1));
    const w = worker(stack, "fenced-lapse");
    const first = await claimed(w.claim(["probe.wide"], 30_000));

    // Renew to a later lease deadline; a stale timer for the original deadline must no-op.
    await sleep(50);

    const renewed = await w.report(first.lease, { leaseMs: 60_000 });

    if (renewed.outcome !== "held") throw new Error("Expected held after renewal");

    expect(
      await runFunction(
        stack,
        internal.core.jobs.leases.lapseIfExpired,
        { jobId, attempt: first.lease.attempt, leaseExpiresAt: first.leaseExpiresAt },
        Schema.Boolean,
      ),
    ).toBe(false);

    // Calling before the current deadline also no-ops.
    expect(
      await runFunction(
        stack,
        internal.core.jobs.leases.lapseIfExpired,
        { jobId, attempt: first.lease.attempt, leaseExpiresAt: renewed.leaseExpiresAt },
        Schema.Boolean,
      ),
    ).toBe(false);

    expect((await jobOf(stack, jobId)).status).toBe("running");

    // Once completed, even matching attempt and deadline safely no-ops.
    expect(await w.finish(first.lease, { outcome: "succeeded" })).toEqual({
      outcome: "settled",
      status: "succeeded",
    });
    expect(
      await runFunction(
        stack,
        internal.core.jobs.leases.lapseIfExpired,
        { jobId, attempt: first.lease.attempt, leaseExpiresAt: renewed.leaseExpiresAt },
        Schema.Boolean,
      ),
    ).toBe(false);
    expect((await jobOf(stack, jobId)).status).toBe("succeeded");
  });

  it("reconciles an expired lease via releaseExpired when a scheduled lapse was missed", async () => {
    if (stack === undefined) return;

    await freshKind(stack, "probe.wide");

    const jobId = only(await enqueue(stack, "probe.wide", 1));
    const w = worker(stack, "missed-schedule");
    const { lease } = await claimed(w.claim(["probe.wide"], 60_000));

    // Simulate a backup restore where the scheduled lapse never fired and the lease is now past due.
    await runFunction(
      stack,
      internal.core.jobs.probe.backdateLease,
      { jobId, leaseExpiresAt: Date.now() - 1_000 },
      Schema.Null,
    );

    const released = await runFunction(
      stack,
      internal.core.jobs.leases.releaseExpired,
      {},
      Schema.Struct({ released: Schema.Finite, more: Schema.Boolean }),
    );

    expect(released.released).toBeGreaterThanOrEqual(1);
    expect(await jobOf(stack, jobId)).toMatchObject({
      status: "queued",
      attempts: lease.attempt,
      error: LAPSED_ERROR,
    });
  });
});
