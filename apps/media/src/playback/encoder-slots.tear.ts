/**
 * Model test for the encoder slot pool, run by tear (`pnpm test:tear` in apps/media).
 *
 * Streams claim, renew, stop and give up on slots in seeded sequences, two actions per round
 * started in the same tick. The pool's fibers run on Effect's own scheduler: tear's
 * `EffectHostScheduler` needs Effect 4.1, and Lar pins 4.0.3. Each stream behaves like
 * `StreamSessions`: it starts its encoder once `ready` completes and its slot is not lost, and
 * closes its scope when it stops, is displaced, gives up waiting, or finds its slot lost.
 */
import { PlaybackSessionId } from "@lar-media/contracts/ids";
import type { TranscodeCapacityReached } from "@lar-media/contracts/media-playback";
import { assert, choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { Data, Deferred, Effect, Exit, Fiber, Option, Predicate, Result, Scope } from "effect";

import * as EncoderSlots from "./encoder-slots.ts";

const LIMIT = 2;

/** A playback session plays for one audience, so each session belongs to one. */
const SESSIONS = {
  household: ["h1", "h2", "h3"],
  guest: ["g1", "g2"],
} as const satisfies Record<EncoderSlots.Audience, ReadonlyArray<string>>;

/** Scheduler turns a drain's probe streams get to start their encoders. */
const PROBE_TURNS = 20;

/** Event-loop turns a step's forked fibers get before tear checks the pool. */
const SETTLE_TURNS = 10;

type Session = (typeof SESSIONS)[EncoderSlots.Audience][number];

type Act =
  | { readonly op: "claim"; readonly audience: EncoderSlots.Audience; readonly session: Session }
  | { readonly op: "renew"; readonly run: number }
  | { readonly op: "stop"; readonly run: number }
  | { readonly op: "giveUp"; readonly run: number }
  | { readonly op: "drain" };

type Reply =
  | { readonly run: number }
  | { readonly claimed: number; readonly started: number }
  | null;

/** Why a run ended; its scope is closed. */
type Ended = "stopped" | "refused" | "gaveUp" | "lost" | "displaced" | "renewed";

/** waiting: claiming a slot. starting: holds one, waiting on `ready`. running: its encoder runs. */
type Phase = "waiting" | "starting" | "running";

/** One encoder run of a stream, as `StreamSessions` holds it. */
interface Run {
  readonly id: number;
  readonly session: Session;
  readonly audience: EncoderSlots.Audience;
  readonly ticket: number;
  readonly scope: Scope.Closeable;
  readonly giveUp: Deferred.Deferred<void>;
  held: EncoderSlots.Held | undefined;
  phase: Phase;
  ended: Ended | undefined;
  /** Household seats of other streams when the pool refused this household claim. */
  refusedAgainst: number | undefined;
}

interface RunSnap {
  readonly id: number;
  readonly session: Session;
  readonly audience: EncoderSlots.Audience;
  readonly ticket: number;
  readonly phase: Phase;
  readonly ended: Ended | null;
  readonly lost: boolean;
  readonly refusedAgainst: number | null;
}

interface Snap {
  /** Encoders running now. */
  readonly running: number;
  /** The most encoders that ever ran at once. */
  readonly peak: number;
  readonly runs: ReadonlyArray<RunSnap>;
}

class GaveUp extends Data.TaggedError("GaveUp")<{}> {}

const claimantOf = (run: Run): EncoderSlots.Claimant => ({
  sessionId: PlaybackSessionId.make(run.session),
  ticket: run.ticket,
});

const isLost = (held: EncoderSlots.Held) => Effect.runSync(held.isLost);

/** Whether `other` holds a place against `run`'s claims: it is not one `run` would take over. */
const holdsPlaceAgainst = (other: Run, run: Run) =>
  other.ended === undefined &&
  other.held !== undefined &&
  !isLost(other.held) &&
  !(other.session === run.session && other.ticket <= run.ticket);

class SlotsApp {
  readonly pool = Effect.runSync(EncoderSlots.make(LIMIT));
  readonly runs: Array<Run> = [];
  running = 0;
  peak = 0;
  private nextTicket = 1;

  perform(action: Act): Effect.Effect<Reply> {
    if (action.op === "claim") return this.claim(action.audience, action.session);

    if (action.op === "drain") return this.drain();

    const run = this.runAt(action.run);

    if (action.op === "renew") return this.renew(run);

    if (action.op === "stop") return this.end(run, "stopped").pipe(Effect.as(null));

    return Deferred.succeed(run.giveUp, undefined).pipe(Effect.as(null));
  }

  /** The test offers only runs it saw, so a missing one is a defect in the test. */
  private runAt(id: number): Run {
    const run = this.runs[id];

    if (run === undefined) throw new Error(`no run ${id}`);

    return run;
  }

  private newRun(session: Session, audience: EncoderSlots.Audience, ticket: number) {
    return Effect.gen({ self: this }, function* () {
      const run: Run = {
        id: this.runs.length,
        session,
        audience,
        ticket,
        scope: yield* Scope.make(),
        giveUp: yield* Deferred.make<void>(),
        held: undefined,
        phase: "waiting",
        ended: undefined,
        refusedAgainst: undefined,
      };

      this.runs.push(run);

      return run;
    });
  }

  private claim(audience: EncoderSlots.Audience, session: Session) {
    return Effect.gen({ self: this }, function* () {
      const run = yield* this.newRun(session, audience, this.nextTicket++);
      const claimant = claimantOf(run);

      const acquire =
        audience === "household"
          ? this.pool.household(run.scope, claimant)
          : this.pool
              .guest(run.scope, claimant)
              .pipe(
                Effect.raceFirst(
                  Deferred.await(run.giveUp).pipe(Effect.andThen(Effect.fail(new GaveUp()))),
                ),
                Effect.interruptible,
              );

      yield* Effect.forkDetach(this.lifecycle(run, acquire, Effect.void));

      return { run: run.id };
    });
  }

  /** The stream's next encoder takes `previous`'s place, then `previous` stops. */
  private renew(previous: Run) {
    return Effect.gen({ self: this }, function* () {
      const run = yield* this.newRun(previous.session, previous.audience, previous.ticket);
      const held = previous.held;

      if (held === undefined) return { run: run.id };
      yield* Effect.forkDetach(
        this.lifecycle(run, held.renew(run.scope), this.end(previous, "renewed")),
      );

      return { run: run.id };
    });
  }

  private lifecycle(
    run: Run,
    acquire: Effect.Effect<EncoderSlots.Held, TranscodeCapacityReached | GaveUp>,
    afterAcquire: Effect.Effect<void>,
  ) {
    return Effect.gen({ self: this }, function* () {
      const acquired = yield* Effect.result(acquire);

      if (Result.isFailure(acquired)) {
        const gaveUp = Predicate.isTagged(acquired.failure, "GaveUp");

        if (!gaveUp) {
          run.refusedAgainst = this.runs.filter(
            (other) => other.audience === "household" && holdsPlaceAgainst(other, run),
          ).length;
        }

        yield* this.end(run, gaveUp ? "gaveUp" : "refused");

        return;
      }

      const held = acquired.success;

      run.held = held;
      run.phase = "starting";
      yield* afterAcquire;

      if (run.audience === "guest") {
        yield* Effect.forkDetach(
          held.displaced.pipe(Effect.andThen(Effect.suspend(() => this.end(run, "displaced")))),
        );
      }

      yield* held.ready;

      if (run.ended !== undefined) return;

      if (yield* held.isLost) {
        yield* this.end(run, "lost");

        return;
      }

      run.phase = "running";
      this.running += 1;
      this.peak = Math.max(this.peak, this.running);
    });
  }

  /** Stops `run`'s encoder, if it runs, and closes its scope. Ends a run once. */
  private end(run: Run, why: Ended): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (run.ended !== undefined) return Effect.void;

      if (run.phase === "running") this.running -= 1;

      run.ended = why;

      return Scope.close(run.scope, Exit.void);
    });
  }

  /** Stops every run, then claims the whole limit for new household streams and starts them. */
  private drain() {
    return Effect.gen({ self: this }, function* () {
      yield* Effect.forEach(this.runs, (run) => this.end(run, "stopped"), { discard: true });

      const probes = yield* Effect.forEach(Array.from({ length: LIMIT }), (_, index) =>
        Effect.gen({ self: this }, function* () {
          const scope = yield* Scope.make();

          const held = yield* this.pool
            .household(scope, {
              sessionId: PlaybackSessionId.make(`probe-${index}`),
              ticket: this.nextTicket++,
            })
            .pipe(Effect.option);

          return { scope, held };
        }),
      );

      const readies = yield* Effect.forEach(probes, ({ held }) =>
        Effect.forkChild(Option.isSome(held) ? held.value.ready : Effect.never),
      );

      for (let turn = 0; turn < PROBE_TURNS; turn += 1) yield* Effect.yieldNow;

      const started = readies.filter((fiber) => fiber.pollUnsafe() !== undefined).length;
      const claimed = probes.filter(({ held }) => Option.isSome(held)).length;

      yield* Effect.forEach(readies, Fiber.interrupt, { discard: true });
      yield* Effect.forEach(probes, ({ scope }) => Scope.close(scope, Exit.void), {
        discard: true,
      });

      return { claimed, started };
    });
  }

  observe(): Snap {
    return {
      running: this.running,
      peak: this.peak,
      runs: this.runs.map((run) => ({
        id: run.id,
        session: run.session,
        audience: run.audience,
        ticket: run.ticket,
        phase: run.phase,
        ended: run.ended ?? null,
        lost: run.held !== undefined && isLost(run.held),
        refusedAgainst: run.refusedAgainst ?? null,
      })),
    };
  }
}

const settle = (turns = SETTLE_TURNS): Promise<void> =>
  turns === 0
    ? Promise.resolve()
    : new Promise<void>((resolve) => setImmediate(resolve)).then(() => settle(turns - 1));

const slots = host<SlotsApp, Act, Reply, Snap>({
  open: () => new SlotsApp(),
  act: (app, action) => Effect.runPromise(app.perform(action)),
  /**
   * Starts a round's actions in the same tick, then runs a drain on its own once their fibers
   * settled, since a drain needs every slot.
   */
  round: async (app, actions) => {
    const replies = await Promise.all(
      actions.map((action) =>
        action.op === "drain" ? Promise.resolve(null) : Effect.runPromise(app.perform(action)),
      ),
    );

    if (!actions.some((action) => action.op === "drain")) return replies;
    await settle();
    const drained = await Effect.runPromise(app.perform({ op: "drain" }));

    return replies.map((reply, index) => (actions[index]?.op === "drain" ? drained : reply));
  },
  observe: (app) => app.observe(),
  /** Lets the fibers an action forked run until they wait on the pool. */
  settle: () => settle(),
});

const live = (runs: ReadonlyArray<Run>) => runs.filter((run) => run.ended === undefined);

export default test<Act, {}, { slots: typeof slots }>({
  id: "encoder-slots",
  description: "Encoder slot pool under concurrent claims, renewals, stops and give-ups",
  maxSteps: 16,
  concurrency: 2,
  hosts: { slots },
  state: () => ({}),

  choices(w): Choice<Act>[] {
    const runs = live(w.apps.slots.runs);

    return [
      ...(["household", "guest"] as const).flatMap((audience) =>
        SESSIONS[audience].map((session) => choice<Act>({ op: "claim", audience, session }, 2)),
      ),
      ...runs
        .filter((run) => run.phase === "running")
        .map((run) => choice<Act>({ op: "renew", run: run.id }, 4)),
      ...runs.map((run) => choice<Act>({ op: "stop", run: run.id }, 2)),
      ...runs
        .filter((run) => run.audience === "guest" && run.phase === "waiting")
        .map((run) => choice<Act>({ op: "giveUp", run: run.id }, 2)),
      choice<Act>({ op: "drain" }),
    ];
  },

  act(w, action) {
    w.hosts.slots.send(action);
  },

  reply(_w, sent, reply) {
    if (sent.action.op === "drain") {
      expect(reply, "drain-frees-every-slot").toEqual({ claimed: LIMIT, started: LIMIT });
    }
  },

  check(w) {
    const app = w.apps.slots;
    const runs = live(app.runs);

    assert(app.peak <= LIMIT, "encoder-limit", `${app.peak} encoders ran at once`);

    for (const run of runs) {
      assert(
        run.phase !== "starting" || app.running >= LIMIT,
        "ready-starts-when-room",
        `run ${run.id} still waits to start with ${app.running} of ${LIMIT} encoders running`,
      );

      if (run.phase === "waiting" && run.audience === "guest") {
        const against = runs.filter((other) => holdsPlaceAgainst(other, run));

        const newer = against.find(
          (other) => other.session === run.session && other.ticket > run.ticket,
        );

        assert(
          newer === undefined,
          "guest-waits-only-while-full",
          `guest run ${run.id} still waits after run ${newer?.id} of its stream took a slot`,
        );
        assert(
          against.length >= LIMIT,
          "guest-waits-only-while-full",
          `guest run ${run.id} still waits with ${against.length} of ${LIMIT} places taken`,
        );
      }

      assert(
        run.audience !== "household" ||
          run.held === undefined ||
          !isLost(run.held) ||
          runs.some(
            (other) => other !== run && other.session === run.session && other.ticket >= run.ticket,
          ),
        "household-lost-only-to-its-own-stream",
        `household run ${run.id} lost its slot with no newer run of its stream`,
      );
    }

    for (const run of app.runs) {
      assert(
        run.refusedAgainst === undefined || run.refusedAgainst >= LIMIT,
        "household-refused-only-when-full",
        `household run ${run.id} was refused with ${run.refusedAgainst} household places taken`,
      );
    }
  },
});
