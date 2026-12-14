import { expect, it } from "vitest";

import { kindDef } from "../../../convex/core/jobs/kinds";
import { LEASE_MS_MIN, step } from "../../../convex/core/jobs/machine";
import type { JobEvent, Report } from "../../../convex/core/jobs/machine";
import type { JobFields, JobWork } from "../../../convex/core/jobs/model";

const maxClaims = 3;

const leaseMs = LEASE_MS_MIN;

const reports = (work: JobWork): ReadonlyArray<Report> => {
  if (work.mode === "reported") return [{ leaseMs, progress: { done: 1, total: 1 } }];

  const choices: Array<Report> = [{ leaseMs }];

  if (!work.sealed) {
    choices.push({ leaseMs, append: { from: work.appended, items: [], sealed: true } });

    if (work.appended < 2) {
      const item = { kind: "probe.items" as const, n: work.appended };

      choices.push({ leaseMs, append: { from: work.appended, items: [item], sealed: false } });
    }
  }

  if (work.done < work.appended) choices.push({ leaseMs, through: work.done + 1 });

  return choices;
};

const events = (job: JobFields): ReadonlyArray<JobEvent> => {
  const choices: Array<JobEvent> = [];

  if (job.status === "queued" && job.attempts < maxClaims) {
    choices.push({ type: "claim", workerId: `worker-${job.attempts + 1}`, leaseMs });
  }

  if (job.status === "running") {
    choices.push({ type: "lapse" }, { type: "restored", end: { outcome: "requeue" } });
  }

  if (job.status === "queued" || job.status === "running") {
    choices.push({ type: "cancel", attempt: job.attempts });
  }

  // A delayed call may carry any lease already issued, even after the job ends.
  for (let attempt = 1; attempt <= job.attempts; attempt++) {
    const lease = { attempt };

    choices.push(
      { type: "check", lease },
      { type: "finish", lease, finish: { outcome: "succeeded" } },
      { type: "finish", lease, finish: { outcome: "failed", error: "retry", retry: true } },
      { type: "finish", lease, finish: { outcome: "failed", error: "stop", retry: false } },
      { type: "finish", lease, finish: { outcome: "deferred", error: "busy", pauseMs: 0 } },
    );

    for (const report of reports(job.work)) choices.push({ type: "report", lease, report });
  }

  return choices;
};

interface State {
  readonly job: JobFields;
  readonly now: number;
  readonly path: ReadonlyArray<JobEvent>;
}

it.each<JobWork>([
  { mode: "items", appended: 0, done: 0, sealed: false },
  { mode: "reported", done: 0, total: null },
])("rejects every older lease across three claims ($mode)", (work) => {
  const initial: JobFields = {
    status: "queued",
    payload: { kind: work.mode === "items" ? "probe.items" : "probe.wide", run: "fencing", n: 0 },
    dedupeKey: null,
    attempts: 0,
    strikes: 0,
    work,
    message: null,
    lastError: null,
  };

  const policy = kindDef(initial.payload.kind);
  const queue: Array<State> = [{ job: initial, now: 0, path: [] }];
  const seen = new Set<string>();
  const probed = new Set<string>();

  // Breadth first. Equal job rows at the same time have the same possible next calls.
  for (const { job, now, path } of queue) {
    for (const event of events(job)) {
      const at = event.type === "lapse" && job.status === "running" ? job.leaseExpiresAt + 1 : now;
      const result = step(job, event, at, policy);

      if ("lease" in event && event.lease.attempt < job.attempts) {
        if (result.ok || result.refused !== "lost") {
          throw new Error(
            `Expected lost after ${JSON.stringify([...path, event])}, got ${JSON.stringify(result)}`,
          );
        }

        probed.add(`${job.attempts}:${job.status}`);
        continue;
      }

      if (!result.ok) continue;

      const claims = job.attempts + (event.type === "claim" ? 1 : 0);

      if (result.next.attempts !== claims) {
        throw new Error(`Expected attempt ${claims} after ${JSON.stringify([...path, event])}`);
      }

      if (!result.changed) continue;

      const key = JSON.stringify([at, result.next]);

      if (seen.has(key)) continue;

      seen.add(key);
      queue.push({ job: result.next, now: at, path: [...path, event] });
    }
  }

  for (const status of ["running", "queued", "succeeded", "failed", "canceled"]) {
    expect(probed).toContain(`${maxClaims}:${status}`);
  }
});
