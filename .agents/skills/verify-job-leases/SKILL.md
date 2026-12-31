---
name: verify-job-leases
description: Check Lar's job lease fencing after changing claims, retries, cancellation, restore, or worker calls. Exhaustively explore bounded event orders against the production job machine.
---

# Verify job leases

After another claim, every check, report or finish from an older attempt must return `lost`.
Otherwise a delayed worker could record progress or finish a job that another worker owns.

## Run from the repository root

Use the locked dependencies (`pnpm install --frozen-lockfile` on a fresh checkout). The checker
uses Vitest 5.0.3 with pnpm 12.3.4 and needs no running stack.

```sh
pnpm exec vitest run --passWithNoTests=false packages/platform/test/core/jobs/lease-fencing.test.ts
```

Both cases must pass. One covers item jobs, the other reported progress. The test also checks
that only claims increment the attempt, exactly once, and that it probes older leases in all
five statuses at the third claim.

## What the check covers

The test explores the production `step` function breadth first. Each edge is one call. It visits
each distinct serialized job row and timestamp once per case. The set of leases issued so far
is exactly attempts 1 through the row's attempt count. This makes repeated paths to the same
state interchangeable. A refusal or unchanged result leaves the stored row alone.

- Start with one queued `probe.items` or `probe.wide` job. Allow up to three claims with distinct
  workers and minimum-length leases. Use the kind's actual strike limit.
- Try cancellation of the current attempt, release after expiry and restore with requeue.
  Time starts at zero and advances only on release, to one millisecond past expiry. A release at
  the exact expiry, when the scheduled one runs, gives the same states and counts.
- Try every issued attempt on checks, reports and finishes. Finishes include success, failure
  with and without immediate retry, and deferral without a pause.
- Report one unit of progress, or for item jobs renew, append one item at a time up to two,
  seal separately and advance the watermark one at a time. Use the row's current offsets.

At the sync commit the search visited 1,438 item states and 204 reported states, including
the two initial rows. It checked 17,701 older-lease calls. These counts describe the scope.
A pass assumes serialized mutations and a pure transition function. It leaves out database
writes, worker scheduling, cross-job effects, delayed wakes, arbitrary payloads and clock
values, snapshot rollback, and attempts beyond three. Expiry alone does not release a lease.

## Read a failure

Read the event list from left to right. The first violation is a shortest path for that job
mode. For example, worker 1 claims, its lease is released on expiry, worker 2 claims, then
worker 1 checks. If that check succeeds, worker 1 can still write under worker 2's lease.

Compare the path to the callers below. If they can submit those events, report the sequence,
expected refusal and actual result. If a caller excludes an event, identify its guard before
changing the generator. A missing status means the search lost coverage. Inspect the paths to
that status before changing the assertion. For an intended contract change, reconcile ADR
0012, the event set and the property together. Never discard a reachable failure to get a pass.

## Keep the check in sync

Last confirmed against product commit `966c555df5984406ce123e2ef3c24ec887a7d941`.
Run this comparison, including any working tree edits.

```sh
git diff 966c555df5984406ce123e2ef3c24ec887a7d941 -- packages/platform/convex/core/jobs/
```

Review these files under `packages/platform/convex/core/jobs/`.

- `machine.ts` owns `step`, `holds`, `settledAlready`, `lapse`, `restored`, `report` and `finish`.
  The test executes these transitions directly.
- `model.ts` defines `jobDocument` and `lease`. `kinds.ts` supplies the probe policies via `kindDef`.
- `store.ts` supplies the assumptions about issuing leases in `claimJob` and committing changes
  in `applyEvent`, which schedules `lapseIfExpired` for each new lease expiry. Check `leases.ts` for
  `lapseIfExpired` and `releaseExpired`, `worker.ts` for `items`, `report` and `finish`, and `held.ts`
  for `withJobLease`. These callers are outside the search.
- The `lapse` event names no attempt, so `lapseIfExpired` is the guard that keeps a release scheduled
  for an older lease off a newer one: it compares the attempt and the exact expiry before the event.

If a field, event or guard changes, confirm that the starting rows, event generator, state key
and expected results still cover the contract. In a scratch edit, remove the attempt mismatch
guard from `holds` and confirm both cases fail. Also try removing the attempt comparison
before `settledAlready` to check repeated finishes. Undo only those edits and rerun. Move both
commit references forward only after confirming the search describes the new code and checking
the bounds again.
