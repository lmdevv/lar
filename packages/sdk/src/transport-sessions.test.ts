/**
 * Which session a call runs in, on the transport alone: the real Convex clients against the fake
 * deployment, whose functions here refuse a signed-out caller as the core does and record who each
 * call ran as.
 */
import {
  Array as Arr,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect";
import * as fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import type { AuthTokenSource, IssuedToken } from "./convex-transport";

import * as Auth from "./auth";
import * as ConvexTransport from "./convex-transport";
import * as FakeConvex from "./testing/fake-convex";
import { jwtExpiringAt, Reply } from "./testing/fake-convex";
import * as TokenStorage from "./token-storage";

type Change = "mutation" | "action";

const PATHS = { mutation: "test:mutation", action: "test:action" } as const;

const NOBODY = "nobody";

/** Every test's last wait, far past what the client's reconnects take. */
const PATIENCE = { timeout: 30_000, interval: 20 };

/** The `renewals`th token of `session`. */
const tokenOf = (session: string, renewals: number): IssuedToken => ({
  token: jwtExpiringAt(Date.now() + 3_600_000 + renewals * 1000, session),
  session: Option.some(session),
  generation: renewals,
});

const nothing = (): void => undefined;

/** Hands out tokens of the session it is told, a new one whenever the last was refused. */
const heldSession = () => {
  let session = Option.none<string>();
  let renewals = 0;
  let gate = Promise.resolve();
  let open = nothing;

  const source: AuthTokenSource = async (refused) => {
    if (Option.isSome(refused)) renewals += 1;
    await gate;

    return Option.match(session, {
      onNone: () => null,
      onSome: (name) => tokenOf(name, renewals),
    });
  };

  return {
    source,
    hold: (next: Option.Option<string>) => {
      session = next;
    },
    /** Keeps every token back until `release`. */
    stall: () => {
      open();
      gate = new Promise((resolve) => {
        open = resolve;
      });
    },
    release: () => {
      open();
    },
  };
};

interface Ran {
  readonly call: number;
  readonly as: string;
}

/** One call, the session it was made in, and how it ended. */
interface Made {
  readonly call: number;
  readonly kind: Change;
  readonly by: string;
  readonly ending: Promise<string>;
}

interface Opened {
  readonly fake: FakeConvex.FakeConvex;
  readonly connection: ConvexTransport.Interface;
  /** Each call that ran, in order, with the session it ran in. */
  readonly ran: ReadonlyArray<Ran>;
  /** Makes a call; the server works on a slow one until `answer`. */
  readonly make: (kind: Change, by: string, slow?: boolean) => Made;
  /** Answers every slow call, those to come as well. */
  readonly answer: () => void;
  readonly setAuth: (
    source: AuthTokenSource | null,
    session: Option.Option<string>,
  ) => Promise<void>;
  readonly close: () => Promise<void>;
}

const decodeArgs = Schema.decodeUnknownEffect(
  Schema.Struct({ call: Schema.Int, slow: Schema.Boolean }),
);

const sessionIn = (authorization: string | undefined): string =>
  authorization === undefined
    ? NOBODY
    : Option.getOrElse(
        TokenStorage.subjectOf(Redacted.make(authorization.replace("Bearer ", ""))),
        () => "unknown",
      );

/** Starts the fake, its functions recording in `ran` and its slow answers waiting for `answers`. */
const startFake = (ran: Array<Ran>, answers: Deferred.Deferred<void>) =>
  Effect.gen(function* () {
    const fake = yield* FakeConvex.make;

    for (const path of Object.values(PATHS)) {
      yield* fake.handle(path, ({ args, authorization }) =>
        Effect.gen(function* () {
          if (authorization === undefined) {
            return Reply.Failure({ code: "unauthenticated", message: "Sign in first" });
          }

          const { call, slow } = yield* Effect.orDie(decodeArgs(args));

          ran.push({ call, as: sessionIn(authorization) });

          if (slow) yield* Deferred.await(answers);

          return Reply.Success({ value: null });
        }),
      );
    }

    return fake;
  });

const withConnection = async <A>(
  body: (opened: Opened) => Promise<A>,
  layer = ConvexTransport.layerWebSocket,
): Promise<A> => {
  const server = Scope.makeUnsafe();
  const client = Scope.makeUnsafe();
  const answers = Deferred.makeUnsafe<void>();
  const ran: Array<Ran> = [];
  let calls = 0;

  try {
    const fake = await Effect.runPromise(Scope.provide(startFake(ran, answers), server));
    const context = await Effect.runPromise(Layer.buildWithScope(layer(fake.url), client));
    const connection = Context.get(context, ConvexTransport.ConvexTransport);

    return await body({
      fake,
      connection,
      ran,
      make: (kind, by, slow = false) => {
        calls += 1;

        return {
          call: calls,
          kind,
          by,
          ending: Effect.runPromise(
            connection.call(kind, PATHS[kind], { call: calls, slow }).pipe(
              Effect.match({
                onSuccess: () => "answered",
                onFailure: (error) => error.name,
              }),
            ),
          ),
        };
      },
      answer: () => {
        Effect.runSync(Deferred.succeed(answers, undefined));
      },
      setAuth: (source, session) => Effect.runPromise(connection.setAuth(source, session)),
      close: () => Effect.runPromise(Scope.close(client, Exit.void)),
    });
  } finally {
    await Effect.runPromise(Scope.close(client, Exit.void));
    await Effect.runPromise(Scope.close(server, Exit.void));
  }
};

/** Runs `each` for one item after another. */
const inOrder = <A>(items: Iterable<A>, each: (item: A) => Promise<void>): Promise<void> =>
  Effect.runPromise(
    Effect.forEach(items, (item) => Effect.promise(() => each(item)), { discard: true }),
  );

const ADA = "ada|1";

const BO = "bo|2";

const signedIn = async (
  { setAuth }: Opened,
  held: ReturnType<typeof heldSession>,
  session: string,
): Promise<void> => {
  held.hold(Option.some(session));
  await setAuth(held.source, Option.some(session));
};

/** One thing that happens to a connection in a random history. */
type Step =
  | { readonly step: "call"; readonly kind: Change; readonly slow: boolean }
  /**
   * The next session is held, and the connection is told of it: `settled` lets it take the session
   * before the next step, `soon` does not, and `late` tells it only after the next step.
   */
  | {
      readonly step: "switch";
      readonly to: "ada" | "bo" | null;
      readonly told: "settled" | "soon" | "late";
    }
  | { readonly step: "pause"; readonly ms: number }
  /**
   * The connection takes the held session's token again, as after a renewal. One that is `soon`
   * may replace a source that has not answered yet, which then hands out no token.
   */
  | { readonly step: "renew"; readonly soon: boolean }
  | {
      readonly step:
        /** The connection runs signed out while the session is still held. */
        | "runSignedOut"
        | "holdTokens"
        | "releaseTokens"
        | "cut"
        | "restore"
        /** The line is back and every quick call has ended, or has had a while to. */
        | "settled"
        | "answer";
    };

const call = fc.record({
  step: fc.constant("call" as const),
  kind: fc.constantFrom<Change>("mutation", "action"),
  slow: fc.boolean(),
});

const plain = <Name extends Step["step"]>(weight: number, name: Name) => ({
  weight,
  arbitrary: fc.record({ step: fc.constant(name) }),
});

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 8, arbitrary: call },
  {
    weight: 3,
    arbitrary: fc.record({
      step: fc.constant("switch" as const),
      to: fc.constantFrom("ada", "bo", null),
      told: fc.constantFrom("settled", "settled", "soon", "late"),
    }),
  },
  { weight: 4, arbitrary: fc.record({ step: fc.constant("pause" as const), ms: fc.nat(30) }) },
  plain(6, "settled"),
  plain(3, "cut"),
  plain(2, "restore"),
  {
    weight: 2,
    arbitrary: fc.record({ step: fc.constant("renew" as const), soon: fc.boolean() }),
  },
  plain(1, "runSignedOut"),
  plain(1, "holdTokens"),
  plain(2, "releaseTokens"),
  plain(1, "answer"),
);

/** What happens to one connection; most start with someone signed in. */
const history: fc.Arbitrary<ReadonlyArray<Step>> = fc
  .tuple(
    fc.constantFrom<ReadonlyArray<Step>>(
      [],
      [{ step: "switch", to: "ada", told: "settled" }],
      [{ step: "switch", to: "ada", told: "settled" }],
    ),
    fc.array(step, { minLength: 4, maxLength: 30, size: "max" }),
  )
  .map(([first, rest]) => Arr.appendAll(first, rest));

/** Whether the connection holds its session's token from `step` on, if it did before. */
const keepsToken = (next: Step): boolean =>
  next.step !== "runSignedOut" &&
  next.step !== "holdTokens" &&
  !(next.step === "renew" && next.soon) &&
  !(next.step === "switch" && next.told !== "settled");

const toldOf = Option.getOrElse(() => NOBODY);

/** Resolves after `count` promise reactions in a row. */
const inReactions = (count: number): Promise<void> =>
  count === 0 ? Promise.resolve() : Promise.resolve().then(() => inReactions(count - 1));

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** What broke a rule while `steps` happened, in words; empty when none did. */
const violations = (steps: ReadonlyArray<Step>): Promise<ReadonlyArray<string>> =>
  withConnection(async (opened) => {
    const { fake, ran, make, answer, setAuth } = opened;
    const held = heldSession();
    const made: Array<Made> = [];
    const quick: Array<Promise<string>> = [];
    const installs: Array<Promise<void>> = [];
    let sessions = 0;
    /** The session held, and the one the connection was told of. */
    let holding = Option.none<string>();
    let told = Option.none<string>();

    const tell = (): void => {
      told = holding;
      installs.push(setAuth(Option.isSome(holding) ? held.source : null, holding));
    };

    const signOutOrIn = (to: "ada" | "bo" | null): void => {
      sessions += 1;
      holding = to === null ? Option.none() : Option.some(`${to}|${String(sessions)}`);
      held.hold(holding);
    };

    const perform = async (next: Step): Promise<void> => {
      switch (next.step) {
        case "call": {
          const sent = make(next.kind, toldOf(told), next.slow);

          made.push(sent);

          if (!next.slow) quick.push(sent.ending);
          break;
        }

        case "switch":
          signOutOrIn(next.to);

          if (next.told !== "late") tell();

          if (next.told === "settled") await Promise.all(installs);
          break;
        case "pause":
          await pause(next.ms);
          break;
        case "renew":
          if (!next.soon) {
            await Promise.all(installs);
            // The source answers in microtasks, so the client has its token by the next timer.
            await pause(0);
          }

          if (Option.isSome(told)) installs.push(setAuth(held.source, told));
          break;
        case "runSignedOut":
          installs.push(setAuth(null, told));
          break;
        case "holdTokens":
          held.stall();
          break;
        case "releaseTokens":
          held.release();
          break;
        case "cut":
          Effect.runSync(fake.cutSync);
          break;
        case "restore":
          Effect.runSync(fake.restoreSync);
          break;
        case "settled":
          Effect.runSync(fake.restoreSync);
          await Promise.race([Promise.all(quick), pause(3000)]);
          break;
        case "answer":
          answer();
          break;
      }
    };

    let late = false;

    await inOrder(steps, async (next) => {
      await perform(next);

      if (late) tell();
      late = next.step === "switch" && next.told === "late";
    });

    // The line, the tokens, and the answers come back.
    held.release();
    Effect.runSync(fake.restoreSync);
    answer();
    const broken: Array<string> = [];

    // A connection that always had its session's token sends what was called without a line.
    if (steps.every(keepsToken)) {
      await inOrder(made, async ({ call: number, kind, by, ending }) => {
        if (kind !== "mutation" || !Option.contains(told, by)) return;
        const ended = await ending;

        if (ended !== "answered") {
          broken.push(`call ${String(number)} of ${by} ended with ${ended} within its session`);
        }
      });
    }

    // One more person signs in.
    signOutOrIn("bo");
    tell();
    await Promise.all(installs);
    const last = make("mutation", toldOf(told));

    made.push(last);

    await inOrder(made, async ({ call: number, by, ending }) => {
      const ended = await Promise.race([ending, pause(PATIENCE.timeout).then(() => "nothing")]);
      const runs = ran.filter((run) => run.call === number);
      const name = `call ${String(number)} of ${by}`;

      if (runs.some((run) => run.as !== by)) broken.push(`${name} ran as ${String(runs[0]?.as)}`);

      if (runs.length > 1) broken.push(`${name} ran ${String(runs.length)} times`);

      if (ended === "answered" && runs.length === 0) broken.push(`${name} never ran but answered`);

      if (!["answered", "TransportError", "Unauthenticated"].includes(ended)) {
        broken.push(`${name} ended with ${ended}`);
      }
    });

    if ((await last.ending) !== "answered") broken.push("the last call got no answer");

    await vi
      .waitFor(() => expect(Effect.runSync(fake.syncConnections)).toBe(1), PATIENCE)
      .catch(() => broken.push("more than one connection stayed open"));

    return broken;
  });

/** Random histories that run side by side in one go, since most of each is waiting. */
const TOGETHER = 50;

describe("a call and the session it was made in", () => {
  it("never runs as anyone but its maker, at most once, and always ends, in any order of events", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(history, {
          minLength: TOGETHER,
          maxLength: TOGETHER,
        }),
        async (histories) => {
          const broken = await Promise.all(
            histories.map(async (steps) => ({ steps, broken: await violations(steps) })),
          );

          expect(broken.filter((ended) => ended.broken.length > 0)).toStrictEqual([]);
        },
      ),
      { numRuns: 4, endOnFailure: true },
    );
  }, 180_000);

  it.each(["mutation", "action"] as const)(
    "fails when it was made signed out and someone signs in before the answer: %s",
    async (kind) => {
      const outcome = await withConnection(async (opened) => {
        Effect.runSync(opened.fake.cutSync);
        const made = opened.make(kind, NOBODY);

        await signedIn(opened, heldSession(), ADA);
        Effect.runSync(opened.fake.restoreSync);
        const next = opened.make(kind, ADA);

        return { made: await made.ending, next: await next.ending, ran: opened.ran };
      });

      expect(outcome).toStrictEqual({
        made: "TransportError",
        next: "answered",
        ran: [{ call: 2, as: ADA }],
      });
    },
    30_000,
  );

  it("never runs with the next session's token before the connection is told of that session", async () => {
    const ranAs = await withConnection(async (opened) => {
      const held = heldSession();

      await signedIn(opened, held, ADA);
      await opened.make("mutation", ADA).ending;
      held.hold(Option.some(BO));
      await opened.setAuth(held.source, Option.some(ADA));
      await Effect.runPromise(opened.connection.authenticated);
      await opened.make("mutation", ADA).ending;

      return new Set(opened.ran.map((run) => run.as));
    });

    expect(ranAs).toStrictEqual(new Set([ADA]));
  }, 30_000);

  it.each(["mutation", "action"] as const)(
    "fails over HTTP when the next session's token is already handed out: %s",
    async (kind) => {
      const outcome = await withConnection(async (opened) => {
        const held = heldSession();

        await signedIn(opened, held, ADA);
        held.hold(Option.some(BO));
        const early = await opened.make(kind, ADA).ending;

        await signedIn(opened, held, BO);

        return { early, next: await opened.make(kind, BO).ending, ran: opened.ran };
      }, ConvexTransport.layerHttp);

      expect(outcome).toStrictEqual({
        early: "TransportError",
        next: "answered",
        ran: [{ call: 2, as: BO }],
      });
    },
  );
});

describe("a connection whose session changes", () => {
  it("stays the same one when someone signs in and no call waits", async () => {
    const states = await withConnection(async (opened) => {
      const held = heldSession();
      const seen: Array<boolean> = [];

      await signedIn(opened, held, ADA);
      const left = opened.make("mutation", ADA, true);

      held.hold(Option.none());
      await opened.setAuth(null, Option.none());
      await left.ending;
      await opened.make("mutation", NOBODY).ending;

      const listening = Effect.runFork(
        opened.connection.connection.pipe(
          Stream.runForEach((state) => Effect.sync(() => seen.push(state.connected))),
        ),
      );

      await signedIn(opened, held, BO);
      await opened.make("mutation", BO).ending;
      await Effect.runPromise(Fiber.interrupt(listening));

      return new Set(seen);
    });

    expect(states).toStrictEqual(new Set([true]));
  }, 30_000);

  it("takes another session at any point of taking one", async () => {
    const outcome = await withConnection(async (opened) => {
      const held = heldSession();
      const endings: Array<string> = [];

      // The client reads a token over a few promise reactions, each a point to replace it at.
      await inOrder(Array.from({ length: 25 }).keys(), async (reactions) => {
        const first = `ada|${String(reactions)}`;
        const last = `bo|${String(reactions)}`;
        const installs = [signedIn(opened, held, first), signedIn(opened, held, `${first}-2`)];

        await inReactions(reactions);
        installs.push(signedIn(opened, held, last));
        await Promise.all(installs);
        endings.push(await opened.make("mutation", last).ending);
      });

      return { endings: new Set(endings), ranAs: opened.ran.map((run) => run.as) };
    });

    expect(outcome).toStrictEqual({
      endings: new Set(["answered"]),
      ranAs: Array.from({ length: 25 }, (_, reactions) => `bo|${String(reactions)}`),
    });
  }, 60_000);

  it("keeps a change through a stall, when it runs signed out until the session is renewed", async () => {
    const outcome = await withConnection(async (opened) => {
      const { connection, fake } = opened;
      let signIns = 0;
      let busy = false;

      Effect.runSync(
        fake.handle("auth:signIn", () =>
          Effect.sync(() => {
            signIns += 1;
            const { token } = tokenOf(ADA, signIns);

            return busy
              ? Reply.Crash({ message: "Convex is busy" })
              : Reply.Success({ value: { tokens: { token, refreshToken: "refresh" } } });
          }),
        ),
      );

      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const auth = yield* Auth.makeEngine({
              convexUrl: fake.url,
              refreshFailureLimit: Duration.zero,
            });

            const until = (stalled: boolean) =>
              Stream.runHead(Stream.filter(auth.reconnecting, (now) => now === stalled));

            yield* auth.open({ provider: "apikey", params: { key: "mk_service" } });
            yield* Effect.promise(() => opened.make("mutation", ADA).ending);
            yield* fake.cutSync;
            busy = true;
            const made = opened.make("mutation", ADA);

            // Each refused token has the engine renew it, which fails until it runs signed out.
            yield* auth
              .accessToken(true)
              .pipe(Effect.ignore, Effect.repeat({ until: () => auth.isReconnecting }));
            busy = false;
            yield* until(false);
            yield* fake.restoreSync;

            const ending = yield* Effect.promise(() => made.ending);

            // The connection asks the engine for tokens, so it closes first.
            yield* Effect.promise(() => opened.close());

            return { ending, ran: opened.ran };
          }),
        ).pipe(
          Effect.provideService(ConvexTransport.ConvexTransport, connection),
          Effect.provide(TokenStorage.layerMemory),
        ),
      );
    });

    expect(outcome).toStrictEqual({
      ending: "answered",
      ran: [
        { call: 1, as: ADA },
        { call: 2, as: ADA },
      ],
    });
  }, 60_000);

  it("runs as the next person when they sign in while the last one's renewed token is handed over", async () => {
    const outcome = await withConnection(async (opened) => {
      const { connection, fake } = opened;
      const handing = Deferred.makeUnsafe<void>();
      const handOver = Deferred.makeUnsafe<void>();
      let holdNext = false;

      // Each session refreshes with its own name, which the key and the refresh token carry.
      Effect.runSync(
        fake.handle("auth:signIn", ({ args }) =>
          Effect.sync(() => {
            const session = JSON.stringify(args).includes(BO) ? BO : ADA;
            const { token } = tokenOf(session, 0);

            return Reply.Success({ value: { tokens: { token, refreshToken: session } } });
          }),
        ),
      );

      const held = ConvexTransport.ConvexTransport.of({
        ...connection,
        setAuth: (source, session) =>
          Effect.gen(function* () {
            if (holdNext) {
              holdNext = false;
              yield* Deferred.succeed(handing, undefined);
              yield* Deferred.await(handOver);
            }

            yield* connection.setAuth(source, session);
          }),
      });

      return Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const auth = yield* Auth.makeEngine({ convexUrl: fake.url });

            yield* auth.open({ provider: "apikey", params: { key: ADA } });
            holdNext = true;
            const catching = yield* Effect.forkChild(auth.catchUp);

            yield* Deferred.await(handing);

            const signingIn = yield* Effect.forkChild(
              auth.open({ provider: "apikey", params: { key: BO } }),
            );

            // Long enough for the sign-in to overtake; a slow machine can only miss the fault.
            yield* Effect.timeoutOption(Fiber.await(signingIn), "500 millis");
            yield* Deferred.succeed(handOver, undefined);
            yield* Fiber.join(catching);
            yield* Fiber.join(signingIn);
            const ending = yield* Effect.promise(() => opened.make("mutation", BO).ending);

            // The connection asks the engine for tokens, so it closes first.
            yield* Effect.promise(() => opened.close());

            return { ending, ran: opened.ran };
          }),
        ).pipe(
          Effect.provideService(ConvexTransport.ConvexTransport, held),
          Effect.provide(TokenStorage.layerMemory),
        ),
      );
    });

    expect(outcome).toStrictEqual({ ending: "answered", ran: [{ call: 1, as: BO }] });
  }, 30_000);

  it("leaves behind the queries and listeners that stopped", async () => {
    const outcome = await withConnection(async (opened) => {
      const { connection, fake } = opened;
      const held = heldSession();
      let heard = 0;

      Effect.runSync(fake.reply("test:watched", Reply.Success({ value: "answer" })));
      await signedIn(opened, held, ADA);

      const listening = Effect.runFork(
        connection.connection.pipe(Stream.runForEach(() => Effect.sync(() => (heard += 1)))),
      );

      const watched = Effect.runFork(
        Stream.runDrain(connection.subscribe("test:watched", { of: "ada" })),
      );

      await vi.waitFor(
        () => expect(Effect.runSync(fake.requestsTo("test:watched")).length).toBeGreaterThan(0),
        PATIENCE,
      );
      await signedIn(opened, held, BO);
      await opened.make("mutation", BO).ending;
      await Effect.runPromise(Fiber.interrupt(listening));
      await Effect.runPromise(Fiber.interrupt(watched));
      const before = heard;

      await signedIn(opened, held, "ada|3");
      await opened.make("mutation", "ada|3").ending;

      await vi.waitFor(() => expect(Effect.runSync(fake.syncConnections)).toBe(1), PATIENCE);

      return {
        heardMore: heard - before,
        askedAs: new Set(
          Effect.runSync(fake.requestsTo("test:watched")).map((asked) =>
            sessionIn(asked.authorization),
          ),
        ),
      };
    });

    expect(outcome).toStrictEqual({ heardMore: 0, askedAs: new Set([ADA, BO]) });
  }, 30_000);

  it("asks a live query only as the people signed in, never signed out between two of them", async () => {
    const people = Array.from(
      { length: 20 },
      (_, at) => `${at % 2 === 0 ? "ada" : "bo"}|${String(at)}`,
    );

    const askedAs = await withConnection(async (opened) => {
      const held = heldSession();
      let last = Option.some(ADA);
      const renew = (): Promise<void> => opened.setAuth(held.source, last);

      Effect.runSync(opened.fake.reply("test:watched", Reply.Success({ value: "answer" })));
      await signedIn(opened, held, ADA);

      const watched = Effect.runFork(
        Stream.runDrain(opened.connection.subscribe("test:watched", {})),
      );

      await opened.make("mutation", ADA).ending;
      await inOrder(people, async (person) => {
        // Each renewal takes a task of its own, in which a new connection that waited would open.
        const renewals = Array.from({ length: 10 }, () => renew());

        last = Option.some(person);
        await Promise.all([...renewals, signedIn(opened, held, person)]);
        await opened.make("mutation", person).ending;
      });
      await Effect.runPromise(Fiber.interrupt(watched));

      return Effect.runSync(opened.fake.requestsTo("test:watched")).map((asked) =>
        sessionIn(asked.authorization),
      );
    });

    expect(askedAs).not.toContain(NOBODY);
    expect(askedAs).toStrictEqual(expect.arrayContaining(people));
  }, 30_000);

  it("tells nothing of the last session's connection once it has another", async () => {
    const waiting = await withConnection(async (opened) => {
      const held = heldSession();
      const counts: Array<number> = [];

      await signedIn(opened, held, ADA);
      await opened.make("mutation", ADA).ending;

      const listening = Effect.runFork(
        opened.connection.connection.pipe(
          Stream.runForEach(({ pendingMutations }) =>
            Effect.sync(() => {
              if (counts.at(-1) !== pendingMutations) counts.push(pendingMutations);
            }),
          ),
        ),
      );

      await vi.waitFor(() => expect(counts).toStrictEqual([0]), PATIENCE);
      const left = opened.make("mutation", ADA, true);

      await vi.waitFor(() => expect(counts.at(-1)).toBe(1), PATIENCE);
      await signedIn(opened, held, BO);
      await left.ending;
      await Effect.runPromise(opened.connection.authenticated);
      await Effect.runPromise(Fiber.interrupt(listening));

      return counts;
    });

    expect(waiting).toStrictEqual([0, 1, 0]);
  }, 30_000);

  it("opens nothing and asks no one for a token once closed", async () => {
    const outcome = await withConnection(async (opened) => {
      let asked = 0;

      await signedIn(opened, heldSession(), ADA);
      await opened.make("mutation", ADA).ending;
      await opened.close();
      await opened.setAuth(() => {
        asked += 1;

        return Promise.resolve(tokenOf(BO, 0));
      }, Option.some(BO));
      await opened.setAuth(null, Option.none());
      // Long enough for a client to connect; a slow machine can only miss the fault.
      await pause(500);

      return { asked, open: Effect.runSync(opened.fake.syncConnections) };
    });

    expect(outcome).toStrictEqual({ asked: 0, open: 0 });
  }, 30_000);
});
