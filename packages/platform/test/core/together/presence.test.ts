import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { api, internal } from "../../../convex/_generated/api";
import type { Id } from "../../../convex/_generated/dataModel";
import { PRESENT_MS } from "../../../convex/core/together/model";
import { followLog, logMark, runFunction, usageSince } from "../../admin";
import type { Member } from "../../devices";
import { newestRows, newestScheduledRuns } from "../../rows";
import { coreStackFromEnvFile } from "../../stack-env";
import type { CoreStack } from "../../stack-env";
import { inOrder } from "../../../convex/core/lib/inOrder";
import { catalog, guestOf, joinedView, sleep, watch } from "../../together";
import type { Catalog, View } from "../../together";

const stack = coreStackFromEnvFile();

// SAFETY: a type predicate, not checked by the compiler. The rows come from the
// `togetherMembers` table, whose validator holds `v.id("togetherMembers")` for `_id`.
const isMemberId = (value: unknown): value is Id<"togetherMembers"> =>
  Schema.is(Schema.String)(value);

const MemberRow = Schema.fromJsonString(
  Schema.Struct({
    _id: Schema.declare(isMemberId),
    userId: Schema.String,
    awaySince: Schema.NullOr(Schema.Finite),
  }),
);

const decodeRow = Schema.decodeUnknownSync(MemberRow);

const ScheduledRun = Schema.fromJsonString(
  Schema.Struct({
    name: Schema.String,
    scheduledTime: Schema.Finite,
    state: Schema.Struct({ kind: Schema.String }),
  }),
);

/** When each pending presence sweep is due, on the server's clock. */
const pendingSweepTimes = (): ReadonlyArray<number> =>
  newestScheduledRuns()
    .map((line) => Schema.decodeSync(ScheduledRun)(line))
    .filter(
      (run) =>
        run.state.kind === "pending" &&
        run.name.includes("together/presence") &&
        run.name.endsWith(":sweep"),
    )
    .map((run) => run.scheduledTime);

const beat = (who: Member) =>
  who.signedIn.client.mutation(api.core.together.heartbeat, { domain: "movies" });

const presence = (view: View, who: Member): boolean | null =>
  view?.state === "joined"
    ? (view.members.find((row) => row.userId === who.userId)?.present ?? null)
    : null;

const joinedSession = async (core: CoreStack): Promise<{ shelf: Catalog; guest: Member }> => {
  const shelf = await catalog(core);
  const guest = await guestOf(core, shelf, "guest");

  const { link } = await shelf.host.signedIn.client.action(api.core.together.create, {
    item: shelf.g,
  });

  await guest.signedIn.client.mutation(api.core.together.join, { domain: "movies", link });

  return { shelf, guest };
};

const sweepAsOf = (core: CoreStack, asOf: number) =>
  runFunction(core, internal.core.together.presence.sweep, { asOf }, Schema.Null);

const SweepState = Schema.Struct({
  beats: Schema.Finite,
  pendingSweeps: Schema.Finite,
  trackedState: Schema.NullOr(Schema.String),
  generation: Schema.NullOr(Schema.Finite),
});

const readSweepState = (core: CoreStack) =>
  runFunction(core, internal.core.together.presence.sweepState, {}, SweepState);

describe.skipIf(stack === undefined)("presence in group sessions", { timeout: 120_000 }, () => {
  it("drops a member whose heartbeat stops from presence, and brings them back", async () => {
    if (stack === undefined) return;
    const { shelf, guest } = await joinedSession(stack);
    const seen = watch(stack, shelf.host, "movies");

    try {
      await seen.until((view) => presence(view, guest) === true);

      // Past `BEAT_WRITE_MS`, so the host's heartbeat is written. The sweep's cutoff is that
      // heartbeat exactly, so only the guest has been silent for `PRESENT_MS`.
      await sleep(1_100);

      const { serverTime } = await beat(shelf.host);

      await sweepAsOf(stack, serverTime + PRESENT_MS);

      const away = await seen.until((view) => presence(view, guest) === false);

      expect(presence(away, shelf.host)).toBe(true);

      await beat(guest);
      await seen.until((view) => presence(view, guest) === true);
    } finally {
      await seen.close();
    }
  });

  it("pauses a playing session when its host goes away, and ends it when they stay away", async () => {
    if (stack === undefined) return;
    const { shelf, guest } = await joinedSession(stack);

    const playing = await shelf.host.signedIn.client.mutation(api.core.together.control, {
      domain: "movies",
      op: { kind: "play" },
    });

    await sweepAsOf(stack, Date.now() + PRESENT_MS + 1_000);

    const paused = await joinedView(guest, "movies");

    expect(paused.clock).toMatchObject({ status: "paused", revision: playing.revision + 1 });
    expect(paused.clock.positionAtAnchorMs).toBeGreaterThanOrEqual(0);
    expect(presence(paused, shelf.host)).toBe(false);

    const host = newestRows("togetherMembers")
      .map((line) => decodeRow(line))
      .find((row) => row.userId === shelf.host.userId);

    if (host?.awaySince === null || host === undefined) throw new Error("the host is not away");

    await runFunction(
      stack,
      internal.core.together.presence.abandon,
      { memberId: host._id, awaySince: host.awaySince + 1 },
      Schema.Null,
    );

    expect((await joinedView(guest, "movies")).clock.status).toBe("paused");

    await runFunction(
      stack,
      internal.core.together.presence.abandon,
      { memberId: host._id, awaySince: host.awaySince },
      Schema.Null,
    );

    expect(
      await guest.signedIn.client.query(api.core.together.get, { domain: "movies" }),
    ).toMatchObject({ state: "ended", reason: "abandoned" });
  });

  it("drops a request whose person left before the host answered", async () => {
    if (stack === undefined) return;
    const shelf = await catalog(stack);
    const asking = await guestOf(stack, shelf, "asking");

    const { link } = await shelf.host.signedIn.client.action(api.core.together.create, {
      item: shelf.g,
      join: "approval",
    });

    await asking.signedIn.client.mutation(api.core.together.join, { domain: "movies", link });

    expect((await joinedView(shelf.host, "movies")).pending).toHaveLength(1);

    await sweepAsOf(stack, Date.now() + PRESENT_MS + 1_000);

    expect((await joinedView(shelf.host, "movies")).pending).toEqual([]);
    expect(await asking.signedIn.client.query(api.core.together.get, { domain: "movies" })).toBe(
      null,
    );
  });

  it("re-runs nobody's view for a heartbeat and writes at most one row", async () => {
    if (stack === undefined) return;
    const { shelf, guest } = await joinedSession(stack);
    const seen = watch(stack, shelf.host, "movies");

    try {
      await seen.until((view) => presence(view, guest) === true);

      const mark = await logMark(stack);

      await inOrder([1, 2, 3], async () => {
        await beat(guest);
        await beat(guest);
        await sleep(1_100);
      });

      const beats = (await usageSince(stack, mark, api.core.together.heartbeat, 6)).filter(
        (call) => call.committed,
      );

      const log = followLog(stack, mark);

      await log.catchUp();

      expect(beats).toHaveLength(6);
      expect(Math.max(...beats.map((call) => call.writes))).toBeLessThanOrEqual(1);
      expect(beats.filter((call) => call.writes === 0).length).toBeGreaterThanOrEqual(3);
      expect(log.usage(api.core.together.get)).toEqual([]);
    } finally {
      await seen.close();
    }
  });

  it("arms one sweep on empty-to-non-empty, avoids duplicate chains, stops when empty, and reconciles after a missed schedule", async () => {
    if (stack === undefined) return;

    // Drain any lingering beats from earlier tests so we start from an empty table.
    await sweepAsOf(stack, Date.now() + PRESENT_MS + 1_000);
    await runFunction(stack, internal.core.together.presence.cancelSweep, {}, Schema.Boolean);

    expect(await readSweepState(stack)).toMatchObject({ beats: 0, pendingSweeps: 0 });

    const { shelf, guest } = await joinedSession(stack);

    // Concurrent heartbeats and joins must keep exactly one pending sweep scheduled.
    await Promise.all([beat(shelf.host), beat(guest), beat(shelf.host), beat(guest)]);

    expect(await readSweepState(stack)).toMatchObject({
      beats: 2,
      pendingSweeps: 1,
      trackedState: "pending",
    });

    const [firstSweepAt] = pendingSweepTimes();

    // The first sweep is due no later than the first member could have been silent for `PRESENT_MS`.
    expect(firstSweepAt).toBeLessThanOrEqual(Date.now() + PRESENT_MS);

    // Simulate a backup restore losing the scheduled sweep while beats remain active.
    expect(
      await runFunction(stack, internal.core.together.presence.cancelSweep, {}, Schema.Boolean),
    ).toBe(true);
    expect(await readSweepState(stack)).toMatchObject({ beats: 2, pendingSweeps: 0 });

    // The reconciliation sweep re-arms a single pending sweep because beats still exist.
    await runFunction(stack, internal.core.together.presence.sweep, {}, Schema.Null);
    expect(await readSweepState(stack)).toMatchObject({
      beats: 2,
      pendingSweeps: 1,
      trackedState: "pending",
    });

    // Calling sweep again while one is already pending must not spawn a second chain.
    await runFunction(stack, internal.core.together.presence.sweep, {}, Schema.Null);
    expect(await readSweepState(stack)).toMatchObject({ beats: 2, pendingSweeps: 1 });

    // An actual scheduled execution must distinguish itself from a future pending sweep and
    // schedule its successor while beats remain.
    const scheduledGen = await runFunction(
      stack,
      internal.core.together.presence.scheduleSweepNow,
      {},
      Schema.Finite,
    );

    const deadline = Date.now() + 10_000;

    const waitForRearm = async (): Promise<typeof SweepState.Type> => {
      const current = await readSweepState(stack);

      if ((current.generation ?? 0) > scheduledGen || Date.now() >= deadline) return current;

      await sleep(100);

      return waitForRearm();
    };

    const rearmed = await waitForRearm();

    expect(rearmed).toMatchObject({
      beats: 2,
      pendingSweeps: 1,
      trackedState: "pending",
      generation: scheduledGen + 1,
    });

    // Once all beats are swept away and no beats remain, the chain stops with zero pending sweeps.
    await runFunction(stack, internal.core.together.presence.cancelSweep, {}, Schema.Boolean);
    await sweepAsOf(stack, Date.now() + PRESENT_MS + 1_000);
    expect(await readSweepState(stack)).toMatchObject({ beats: 0, pendingSweeps: 0 });
  });
});
