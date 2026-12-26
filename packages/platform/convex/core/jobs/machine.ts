import { cut } from "../../movies/bounds";
import type { JobItem } from "./kinds";
import type { JobCommon, JobFields, JobWork, Lease } from "./model";

type Attempt = Pick<Lease, "attempt">;

export const LEASE_MS_MIN = 5000;

export const LEASE_MS_MAX = 600_000;

export const ITEM_BATCH_MAX = 4000;

export const LAPSED_ERROR = "The worker stopped responding";

/** The `lastError` of a job a restore put back in the queue. */
export const RESTORED_ERROR = "The server was restored from a backup taken while this ran";

/** Most characters a job's message or error keeps (ADR 0012, "Finished jobs"). */
export const JOB_TEXT_MAX = 4096;

/** What ends a message or error that was cut to `JOB_TEXT_MAX`. */
export const CUT_MARK = "… (cut)";

/** A worker's message or error as a job keeps it: cut to `JOB_TEXT_MAX` with `CUT_MARK`. */
const bounded = (text: string): string =>
  text.length <= JOB_TEXT_MAX ? text : `${cut(text, JOB_TEXT_MAX - CUT_MARK.length)}${CUT_MARK}`;

export interface Policy {
  readonly maxStrikes: number;
}

/** What a holder sends with a report. Every field but the lease length is optional. */
export interface Report {
  readonly leaseMs: number;
  readonly message?: string;
  /** Reported kinds only. */
  readonly progress?: { readonly done: number; readonly total: number | null };
  /** Item kinds only: items numbered from `from`, which must equal the job's `appended`. */
  readonly append?: {
    readonly from: number;
    readonly items: ReadonlyArray<JobItem>;
    readonly sealed: boolean;
  };
  /** Item kinds only: every item below `through` is done. At or below the watermark, a no-op. */
  readonly through?: number;
}

export type Finish =
  | { readonly outcome: "succeeded"; readonly message?: string }
  | {
      readonly outcome: "failed";
      readonly error: string;
      /** Back to the queue while strikes remain; false fails the job now. */
      readonly retry: boolean;
      /** How long a retry waits before a claim may take it; absent retries at once. */
      readonly retryInMs?: number;
    }
  | {
      /**
       * The attempt could not run because something outside the job was unavailable or turned
       * off: back to the queue with no strike, and the store pauses the whole kind for `pauseMs`,
       * or not at all for 0.
       */
      readonly outcome: "deferred";
      readonly error: string;
      readonly pauseMs: number;
    };

/** How a restore ends a running job (the `restored` event). */
type Restored =
  | { readonly outcome: "requeue" }
  | { readonly outcome: "succeed"; readonly message: string };

export type JobEvent =
  | { readonly type: "claim"; readonly workerId: string; readonly leaseMs: number }
  | { readonly type: "report"; readonly lease: Attempt; readonly report: Report }
  /** A holder's call with nothing of its own to record, such as reading its items. */
  | { readonly type: "check"; readonly lease: Attempt }
  | { readonly type: "finish"; readonly lease: Attempt; readonly finish: Finish }
  /**
   * Stop the job. `attempt` is the attempt the canceller saw, the job's `attempts` then; a cancel
   * from a person names it, so it never stops an attempt claimed after they looked. Null stops
   * whichever attempt holds the job, for the core's own cancels, such as a removed library's scan.
   */
  | { readonly type: "cancel"; readonly attempt: number | null }
  | { readonly type: "lapse" }
  /**
   * A waiting retry's time came: the job becomes claimable. `attempt` is the attempt that asked
   * to wait, so a wake meant for an earlier wait changes nothing; null wakes any due job.
   */
  | { readonly type: "wake"; readonly attempt: number | null }
  /**
   * A restored snapshot caught the job running, and its worker has moved on: `requeue` puts it
   * back in the queue at once, whatever its lease, with no strike; `succeed` ends it with
   * `message`, for a job whose result the restore itself is, such as the backup being restored.
   */
  | { readonly type: "restored"; readonly end: Restored };

export type ItemWrite =
  /** Delete the done items with `from <= seq < to`. */
  | { readonly type: "drop"; readonly from: number; readonly to: number }
  /** Insert `items` with seq numbers from `from`. */
  | { readonly type: "insert"; readonly from: number; readonly items: ReadonlyArray<JobItem> }
  /** Schedule `leases.purgeItems` for a finished job's items from `from` up. */
  | { readonly type: "purge"; readonly from: number };

type ItemsWork = Extract<JobWork, { mode: "items" }>;

export type Refusal =
  /** The job was canceled at this attempt; the worker stops. */
  | { readonly refused: "canceled" }
  /** Another attempt holds the job, or it went back to the queue, or it finished otherwise. */
  | { readonly refused: "lost" }
  /** An append whose `from` is not `appended`: the worker resyncs from the returned count. */
  | { readonly refused: "outOfOrder"; readonly appended: number }
  /** A success of an item kind with items unsealed or not done. */
  | { readonly refused: "unfinished"; readonly work: ItemsWork }
  /** A claim of a job that is not queued. */
  | { readonly refused: "notClaimable" }
  /** A cancel named an attempt the job has moved past: it was claimed again since. */
  | { readonly refused: "movedOn" };

export type Step =
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly next: JobFields;
      readonly writes: ReadonlyArray<ItemWrite>;
    }
  | ({ readonly ok: false } & Refusal);

type Running = Extract<JobFields, { status: "running" }>;

const commonOf = (job: JobFields): JobCommon => {
  const common = {
    payload: job.payload,
    dedupeKey: job.dedupeKey,
    attempts: job.attempts,
    strikes: job.strikes,
    work: job.work,
    message: job.message,
  };

  return job.hidden === undefined ? common : { ...common, hidden: job.hidden };
};

const unchanged = (job: JobFields): Step => ({ ok: true, changed: false, next: job, writes: [] });

const moved = (next: JobFields, writes: ReadonlyArray<ItemWrite> = []): Step => ({
  ok: true,
  changed: true,
  next,
  writes,
});

const refuse = (refusal: Refusal): Step => ({ ok: false, ...refusal });

const purgeOf = (work: JobWork): ReadonlyArray<ItemWrite> =>
  work.mode === "items" && work.appended > work.done ? [{ type: "purge", from: work.done }] : [];

const checkLeaseMs = (leaseMs: number): void => {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < LEASE_MS_MIN || leaseMs > LEASE_MS_MAX) {
    throw new Error(`A lease lasts ${LEASE_MS_MIN} to ${LEASE_MS_MAX} ms; got ${leaseMs}`);
  }
};

const canceled = (job: Running, now: number): Step =>
  moved({ ...commonOf(job), status: "canceled", finishedAt: now }, purgeOf(job.work));

const holds = (
  job: JobFields,
  lease: Attempt,
):
  | { readonly held: true; readonly job: Running }
  | { readonly held: false; readonly refused: "canceled" | "lost" } => {
  if (job.attempts !== lease.attempt) return { held: false, refused: "lost" };

  if (job.status === "running") return { held: true, job };

  return { held: false, refused: job.status === "canceled" ? "canceled" : "lost" };
};

interface WorkUpdate {
  readonly work: JobWork;
  readonly progressed: boolean;
  readonly writes: ReadonlyArray<ItemWrite>;
}

const reportedWork = (work: Extract<JobWork, { mode: "reported" }>, report: Report): WorkUpdate => {
  if (report.append !== undefined || report.through !== undefined) {
    throw new Error("A reported job takes progress, not items");
  }

  if (report.progress === undefined) return { work, progressed: false, writes: [] };

  return {
    work: { mode: "reported", done: report.progress.done, total: report.progress.total },
    progressed: false,
    writes: [],
  };
};

const itemsWork = (job: Running, work: ItemsWork, report: Report): WorkUpdate | Refusal => {
  if (report.progress !== undefined) throw new Error("An item job takes items, not progress");

  const writes: Array<ItemWrite> = [];
  let next = work;

  if (report.append !== undefined) {
    const { from, items, sealed } = report.append;

    if (from !== work.appended) return { refused: "outOfOrder", appended: work.appended };

    if (work.sealed && (items.length > 0 || !sealed)) {
      throw new Error("An append after the items were sealed");
    }

    if (items.length > ITEM_BATCH_MAX) {
      throw new Error(`A report appends at most ${ITEM_BATCH_MAX} items; got ${items.length}`);
    }

    if (items.some((item) => item.kind !== job.payload.kind)) {
      throw new Error(`An append of items of another kind to a ${job.payload.kind} job`);
    }

    if (items.length > 0) writes.push({ type: "insert", from, items });

    next = { ...next, appended: from + items.length, sealed };
  }

  if (report.through !== undefined && report.through > next.done) {
    const { through } = report;

    if (!Number.isSafeInteger(through) || through > next.appended) {
      throw new Error(`Items done through ${through}, past the ${next.appended} appended`);
    }

    if (through - next.done > ITEM_BATCH_MAX) {
      throw new Error(
        `A report completes at most ${ITEM_BATCH_MAX} items; got ${through - next.done}`,
      );
    }

    writes.push({ type: "drop", from: next.done, to: through });
    next = { ...next, done: through };
  }

  return {
    work: next,
    progressed: next.appended > work.appended || next.done > work.done,
    writes,
  };
};

const report = (job: Running, event: Report, now: number): Step => {
  checkLeaseMs(event.leaseMs);

  const result =
    job.work.mode === "reported" ? reportedWork(job.work, event) : itemsWork(job, job.work, event);

  if ("refused" in result) return refuse(result);

  return moved(
    {
      ...job,
      work: result.work,
      message: event.message === undefined ? job.message : bounded(event.message),
      leaseExpiresAt: now + event.leaseMs,
      strikes: result.progressed ? 0 : job.strikes,
      progressed: job.progressed || result.progressed,
    },
    result.writes,
  );
};

const failed = (job: Running, error: string, strikes: number, now: number): Step =>
  moved({ ...commonOf(job), strikes, status: "failed", finishedAt: now, error }, purgeOf(job.work));

const finish = (job: Running, end: Finish, now: number, policy: Policy): Step => {
  if (end.outcome === "succeeded") {
    const { work } = job;

    if (work.mode === "items" && !(work.sealed && work.done === work.appended)) {
      return refuse({ refused: "unfinished", work });
    }

    return moved({
      ...commonOf(job),
      message: end.message === undefined ? job.message : bounded(end.message),
      status: "succeeded",
      finishedAt: now,
    });
  }

  if (end.outcome === "deferred") {
    checkPauseMs(end.pauseMs);

    return moved({ ...commonOf(job), status: "queued", lastError: bounded(end.error) });
  }

  const strikes = job.strikes + 1;

  const error = bounded(end.error);

  if (end.retry && strikes < policy.maxStrikes) {
    const queued = { ...commonOf(job), strikes, status: "queued" as const, lastError: error };

    if (end.retryInMs === undefined) return moved(queued);

    checkPauseMs(end.retryInMs);

    return moved({ ...queued, waitUntil: now + end.retryInMs });
  }

  return failed(job, error, strikes, now);
};

/** The longest a kind pauses or a retry waits: a day. */
export const WAIT_MS_MAX = 24 * 60 * 60 * 1000;

export const checkPauseMs = (ms: number): void => {
  if (!Number.isSafeInteger(ms) || ms < 0 || ms > WAIT_MS_MAX) {
    throw new Error(`A pause or a retry waits 0 to ${WAIT_MS_MAX} ms; got ${ms}`);
  }
};

const wake = (job: JobFields, attempt: number | null, now: number): Step => {
  if (job.status !== "queued" || job.waitUntil === undefined || job.waitUntil > now) {
    return unchanged(job);
  }

  if (attempt !== null && attempt !== job.attempts) return unchanged(job);

  return moved({ ...commonOf(job), status: "queued", lastError: job.lastError });
};

const lapse = (job: Running, now: number, policy: Policy): Step => {
  if (job.leaseExpiresAt > now) return unchanged(job);

  if (job.cancelRequestedAt !== null) return canceled(job, now);

  const strikes = job.progressed ? job.strikes : job.strikes + 1;

  if (strikes >= policy.maxStrikes) return failed(job, LAPSED_ERROR, strikes, now);

  return moved({ ...commonOf(job), strikes, status: "queued", lastError: LAPSED_ERROR });
};

const restored = (job: Running, end: Restored, now: number): Step => {
  if (end.outcome === "succeed") {
    return moved(
      { ...commonOf(job), message: bounded(end.message), status: "succeeded", finishedAt: now },
      purgeOf(job.work),
    );
  }

  if (job.cancelRequestedAt !== null) return canceled(job, now);

  return moved({ ...commonOf(job), status: "queued", lastError: RESTORED_ERROR });
};

const settledAlready = (job: JobFields, end: Finish): boolean =>
  (job.status === "succeeded" && end.outcome === "succeeded") ||
  (job.status === "failed" && end.outcome === "failed") ||
  (job.status === "queued" &&
    ((end.outcome === "failed" && end.retry) || end.outcome === "deferred"));

/**
 * The one transition function.
 *
 * @throws Error on a defect no validator catches: a lease length outside 5 s to 10 min, a pause or
 * a retry's wait outside 0 to a day, a report that mixes item and reported progress, an append
 * past the seal or of another kind's items, more than `ITEM_BATCH_MAX` items, or a `through` past
 * `appended`.
 */
export const step = (job: JobFields, event: JobEvent, now: number, policy: Policy): Step => {
  if (event.type === "claim") {
    if (job.status !== "queued") return refuse({ refused: "notClaimable" });

    checkLeaseMs(event.leaseMs);

    return moved({
      ...commonOf(job),
      attempts: job.attempts + 1,
      status: "running",
      workerId: event.workerId,
      leaseExpiresAt: now + event.leaseMs,
      claimedAt: now,
      progressed: false,
      cancelRequestedAt: null,
    });
  }

  if (event.type === "cancel") {
    if (job.status !== "queued" && job.status !== "running") return unchanged(job);

    if (event.attempt !== null && event.attempt !== job.attempts) {
      return refuse({ refused: "movedOn" });
    }

    if (job.status === "queued") {
      return moved({ ...commonOf(job), status: "canceled", finishedAt: now }, purgeOf(job.work));
    }

    return job.cancelRequestedAt === null
      ? moved({ ...job, cancelRequestedAt: now, dedupeKey: null })
      : unchanged(job);
  }

  if (event.type === "lapse") {
    return job.status === "running" ? lapse(job, now, policy) : unchanged(job);
  }

  if (event.type === "wake") return wake(job, event.attempt, now);

  if (event.type === "restored") {
    return job.status === "running" ? restored(job, event.end, now) : unchanged(job);
  }

  if (
    event.type === "finish" &&
    job.attempts === event.lease.attempt &&
    settledAlready(job, event.finish)
  ) {
    return unchanged(job);
  }

  const held = holds(job, event.lease);

  if (!held.held) return refuse({ refused: held.refused });

  if (held.job.cancelRequestedAt !== null) return canceled(held.job, now);

  if (event.type === "check") return unchanged(held.job);

  return event.type === "report"
    ? report(held.job, event.report, now)
    : finish(held.job, event.finish, now, policy);
};

export interface KindQueue<JobId> {
  readonly cap: number;
  readonly running: number;
  readonly head: { readonly jobId: JobId; readonly createdAt: number } | null;
}

/**
 * The cap rule: the oldest queued job among kinds below their cap, or null. A full kind offers
 * nothing, so its queued jobs never block another kind's.
 */
export const pickClaim = <JobId>(queues: ReadonlyArray<KindQueue<JobId>>): JobId | null => {
  let best: KindQueue<JobId>["head"] = null;

  for (const queue of queues) {
    if (
      queue.running < queue.cap &&
      queue.head !== null &&
      (best === null || queue.head.createdAt < best.createdAt)
    ) {
      best = queue.head;
    }
  }

  return best?.jobId ?? null;
};

export const progressOf = (
  work: JobWork,
): { readonly done: number; readonly total: number | null } =>
  work.mode === "reported"
    ? { done: work.done, total: work.total }
    : { done: work.done, total: work.sealed ? work.appended : null };
