import type { AuthTokenFetcher } from "convex/browser";
import { ConvexError, convexToJson, jsonToConvex } from "convex/values";
import type { Value } from "convex/values";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Queue,
  Schedule,
  Schema,
  Scope,
  Stream,
  Struct,
} from "effect";
import { describe, expect, it } from "vitest";

import * as Auth from "./auth";
import { acrossReconnects } from "./calls";
import * as ConvexTransport from "./convex-transport";
import { clientTokenFetchers, translateFailure } from "./convex-transport";
import * as FakeConvex from "./testing/fake-convex";
import { issuedOf, jwtIssuedAt, Reply } from "./testing/fake-convex";
import * as TokenStorage from "./token-storage";

const decodeSetupStatus = Schema.decodeUnknownEffect(
  Schema.Struct({ hasLibraries: Schema.Boolean }),
);

/** What a setup status answer says about libraries, as the subscription test records it. */
const librariesOf = (answer: Value) =>
  Effect.map(decodeSetupStatus(answer), ({ hasLibraries }) => `libraries: ${String(hasLibraries)}`);

/** Long enough for the client's ten-second refresh leeway, short enough to outlive in a test. */
const TOKEN_LIFETIME_SECONDS = 12;

const mintToken = (): Reply =>
  Reply.Success({
    value: {
      tokens: {
        token: jwtIssuedAt(Date.now(), TOKEN_LIFETIME_SECONDS, "service|session"),
        refreshToken: "refresh",
      },
    },
  });

const askAfterFirstTokenExpires = (signIn: (request: { readonly args: unknown }) => Reply) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* FakeConvex.make;

        yield* fake.handle("auth:signIn", (request) => Effect.sync(() => signIn(request)));
        yield* fake.reply("account:viewer", Reply.Success({ value: "signed in" }));

        const context = yield* Layer.build(
          Layer.merge(ConvexTransport.layerWebSocket(fake.url), TokenStorage.layerMemory),
        );

        const auth = yield* Auth.makeEngine({ convexUrl: fake.url }).pipe(
          Effect.provideContext(context),
        );

        const transport = Context.get(context, ConvexTransport.ConvexTransport);
        const viewer = transport.call("query", "account:viewer", {});

        // Start at the top of a second, so the sign-in and the client's first refresh share it.
        yield* Effect.sleep(Duration.millis(1000 - (Date.now() % 1000)));
        yield* auth.open({ provider: "apikey", params: { key: "mk_service" } });
        const signedInAt = Date.now();

        expect(yield* viewer).toBe("signed in");

        yield* Effect.sleep(
          Duration.millis(signedInAt + (TOKEN_LIFETIME_SECONDS + 1) * 1000 - Date.now()),
        );

        const later = yield* viewer.pipe(Effect.timeout(Duration.seconds(5)));

        expect(new Set(yield* fake.acceptedTokens).size).toBeGreaterThan(1);

        return later;
      }),
    ),
  );

/**
 * How often a source that keeps handing back its token was asked before and after `stop` ends
 * the connection's use of it. That token makes the connection ask again, waiting longer each
 * time; stopped, it must not ask any more.
 */
const asksAround = (
  stop: (connection: ConvexTransport.Interface, scope: Scope.Closeable) => Effect.Effect<void>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* FakeConvex.make;
        const scope = yield* Scope.make();

        const context = yield* Layer.buildWithScope(
          ConvexTransport.layerWebSocket(fake.url),
          scope,
        );

        const connection = Context.get(context, ConvexTransport.ConvexTransport);
        const token = jwtIssuedAt(Date.now(), 3600, "user|session");
        let asked = 0;

        yield* connection.setAuth(() => {
          asked += 1;

          return Promise.resolve(issuedOf(token));
        }, Option.none());
        yield* Effect.sync(() => asked).pipe(
          Effect.repeat({ until: (count) => count >= 2, schedule: Schedule.spaced("50 millis") }),
          Effect.timeout(Duration.seconds(5)),
        );
        yield* stop(connection, scope);
        const stopped = asked;

        // Long enough for two more asks at the first waits, one and two seconds.
        yield* Effect.sleep(Duration.seconds(3.5));

        return { stopped, later: asked };
      }),
    ),
  );

describe.concurrent("layerWebSocket", () => {
  it("keeps a session working when a refresh in its sign-in second mints the same token", async () => {
    // Convex Auth signs to the second, so that refresh returns the sign-in's very token.
    expect(await askAfterFirstTokenExpires(mintToken)).toBe("signed in");
  }, 30_000);

  it("keeps a session working when refreshing fails for a while", async () => {
    let failingUntil = Number.POSITIVE_INFINITY;

    const answer = await askAfterFirstTokenExpires(({ args }) => {
      if (!Predicate.hasProperty(args, "refreshToken")) {
        failingUntil = Date.now() + 4000;

        return mintToken();
      }

      return Date.now() < failingUntil ? Reply.Crash({ message: "Convex is busy" }) : mintToken();
    });

    expect(answer).toBe("signed in");
  }, 30_000);

  it("stops asking for a token once signed out", async () => {
    const { stopped, later } = await asksAround((connection) =>
      connection.setAuth(null, Option.none()),
    );

    expect(later).toBe(stopped);
  }, 15_000);

  it("comes back when a new token source arrives while Convex waits to reauthenticate", async () => {
    const answer = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply("account:viewer", Reply.Success({ value: "signed in" }));
          const context = yield* Layer.build(ConvexTransport.layerWebSocket(fake.url));
          const connection = Context.get(context, ConvexTransport.ConvexTransport);
          const signedIn = jwtIssuedAt(Date.now(), 3600, "user|session-1");
          const refreshed = jwtIssuedAt(Date.now(), 3600, "user|session-1-refreshed");
          let asked = 0;

          // The first refresh works; later ones keep failing, handing back the token they have.
          yield* connection.setAuth(() => {
            asked += 1;

            return Promise.resolve(issuedOf(asked === 1 ? signedIn : refreshed));
          }, Option.none());
          yield* connection.call("query", "account:viewer", { ask: 1 });
          yield* Effect.sleep(Duration.millis(300));

          // Convex stops the socket and asks for a new token, which does not come.
          yield* fake.rejectAcceptedTokens;
          yield* Effect.sleep(Duration.millis(300));

          // Signing in again, as the media service's probe does.
          const second = jwtIssuedAt(Date.now(), 3600, "user|session-2");

          yield* connection.setAuth(ConvexTransport.fixedToken(second), Option.none());

          return yield* connection
            .call("query", "account:viewer", { ask: 2 })
            .pipe(Effect.timeout(Duration.seconds(5)));
        }),
      ),
    );

    expect(answer).toBe("signed in");
  }, 20_000);

  it("drops a query from the connection once its caller stops waiting", async () => {
    const peak = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          // The connection drops before any answer, so every query the client holds is sent again.
          yield* fake.reply("account:viewer", Reply.Drop());
          const context = yield* Layer.build(ConvexTransport.layerWebSocket(fake.url));
          const connection = Context.get(context, ConvexTransport.ConvexTransport);

          for (let ask = 0; ask < 5; ask += 1) {
            yield* connection
              .call("query", "account:viewer", { ask })
              .pipe(Effect.timeoutOption(Duration.millis(300)));
          }

          yield* fake.reply("account:viewer", Reply.Success({ value: "answered" }));

          expect(
            yield* connection
              .call("query", "account:viewer", { ask: "last" })
              .pipe(Effect.timeout(Duration.seconds(10))),
          ).toBe("answered");

          return yield* fake.peakSubscriptions("account:viewer");
        }),
      ),
    );

    expect(peak).toBe(1);
  }, 20_000);

  it("hands a second subscriber to a query and its arguments the first one's subscription and answer", async () => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply("account:viewer", Reply.Success({ value: "answered" }));
          const context = yield* Layer.build(ConvexTransport.layerWebSocket(fake.url));
          const connection = Context.get(context, ConvexTransport.ConvexTransport);
          const first = yield* Deferred.make<Value>();

          // The first subscriber stays subscribed, as a held query does, for the rest of the test.
          yield* connection.subscribe("account:viewer", { ask: 1 }).pipe(
            Stream.runForEach((value) => Deferred.succeed(first, value)),
            Effect.forkScoped,
          );

          const answered = yield* Deferred.await(first);

          const second = yield* connection
            .subscribe("account:viewer", { ask: 1 })
            .pipe(Stream.runHead, Effect.timeout(Duration.seconds(5)));

          const shared = {
            asked: (yield* fake.requestsTo("account:viewer")).length,
            peak: yield* fake.peakSubscriptions("account:viewer"),
          };

          // Other arguments are another query, so it takes a subscription of its own.
          const other = yield* connection
            .subscribe("account:viewer", { ask: 2 })
            .pipe(Stream.runHead, Effect.timeout(Duration.seconds(5)));

          return {
            answered,
            second,
            shared,
            other,
            apart: {
              asked: (yield* fake.requestsTo("account:viewer")).length,
              peak: yield* fake.peakSubscriptions("account:viewer"),
            },
          };
        }),
      ),
    );

    expect(seen).toEqual({
      answered: "answered",
      second: Option.some("answered"),
      shared: { asked: 1, peak: 1 },
      other: Option.some("answered"),
      apart: { asked: 2, peak: 2 },
    });
  }, 20_000);

  it("runs signed out while the server keeps failing to renew the session, then signs in again", async () => {
    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;
          let refreshes = 0;
          let failing = true;

          // Signing in and the client's first refresh work; later refreshes fail until the server
          // recovers, and then renew the same session.
          yield* fake.handle("auth:signIn", (request) =>
            Effect.sync(() => {
              const refresh = Predicate.hasProperty(request.args, "refreshToken");

              if (refresh) refreshes += 1;

              return refresh && refreshes > 1 && failing
                ? Reply.Crash({ message: "Convex is busy" })
                : Reply.Success({
                    value: {
                      tokens: {
                        // One session throughout, as a renewal keeps it; the lifetime tells tokens apart.
                        token: jwtIssuedAt(Date.now(), 3600 + refreshes, "service|session"),
                        refreshToken: "refresh",
                      },
                    },
                  });
            }),
          );
          yield* fake.reply("account:viewer", Reply.Success({ value: "public answer" }));
          // Answers a signed-in connection only, as most queries do.
          yield* fake.handle("setup:status", (request) =>
            Effect.succeed(
              request.authorization === undefined
                ? Reply.Failure({ code: "unauthenticated", message: "Sign in first" })
                : Reply.Success({ value: { hasOwner: true, hasLibraries: refreshes > 1 } }),
            ),
          );

          const context = yield* Layer.build(
            Layer.merge(ConvexTransport.layerWebSocket(fake.url), TokenStorage.layerMemory),
          );

          const auth = yield* Auth.makeEngine({
            convexUrl: fake.url,
            refreshFailureLimit: Duration.seconds(5),
          }).pipe(Effect.provideContext(context));

          const transport = Context.get(context, ConvexTransport.ConvexTransport);
          const seen = yield* Queue.unbounded<string>();

          yield* auth.open({ provider: "apikey", params: { key: "mk_service" } });
          yield* fake.acceptedTokens.pipe(
            Effect.repeat({
              until: (accepted) => new Set(accepted).size >= 2,
              schedule: Schedule.spaced("50 millis"),
            }),
            Effect.timeout(Duration.seconds(5)),
          );
          yield* acrossReconnects(auth, transport.subscribe("setup:status", {})).pipe(
            Stream.mapEffect(librariesOf),
            Stream.runForEach((libraries) => Queue.offer(seen, libraries)),
            Effect.catch((error) => Queue.offer(seen, `failed: ${Struct.get(error, "_tag")}`)),
            Effect.forkScoped,
          );
          const first = yield* Queue.take(seen);

          // Convex stops the socket until the client hands it another token, or none.
          yield* fake.rejectAcceptedTokens;

          const answered = yield* transport
            .call("query", "account:viewer", { ask: 2 })
            .pipe(Effect.timeout(Duration.seconds(20)));

          const whileFailing = {
            status: yield* auth.currentStatus,
            reconnecting: yield* Stream.runHead(auth.reconnecting),
          };

          const asked = yield* transport.call("query", "setup:status", {}).pipe(
            Effect.flatMap(librariesOf),
            Effect.catch((error) => Effect.succeed(`failed: ${Struct.get(error, "_tag")}`)),
            Effect.timeout(Duration.seconds(5)),
          );

          failing = false;
          yield* Stream.runHead(Stream.filter(auth.reconnecting, (waiting) => !waiting)).pipe(
            Effect.timeout(Duration.seconds(20)),
          );
          const later = yield* Queue.take(seen).pipe(Effect.timeout(Duration.seconds(5)));

          return {
            first,
            answered,
            whileFailing,
            asked,
            later,
            status: yield* auth.currentStatus,
          };
        }),
      ),
    );

    expect(outcome).toStrictEqual({
      first: "libraries: false",
      answered: "public answer",
      whileFailing: { status: "signedIn", reconnecting: Option.some(true) },
      // A one-shot query is not asked again: it fails as it would signed out.
      asked: "failed: Unauthenticated",
      later: "libraries: true",
      status: "signedIn",
    });
  }, 60_000);

  it("stops asking for a token once closed", async () => {
    const { stopped, later } = await asksAround((_, scope) => Scope.close(scope, Exit.void));

    expect(later).toBe(stopped);
  }, 15_000);
});

/** The token `sent` names, or `unsettled`. */
const tokenSent = (sent: ConvexTransport.SentWith): string | undefined =>
  ConvexTransport.SentWith.$match(sent, {
    Token: ({ issued }) => Option.getOrUndefined(Option.map(issued, (token) => token.token)),
    Unsettled: () => "unsettled",
  });

describe("the HTTP connection", () => {
  // Main kept this order through ConvexHttpClient's own mutation queue, so this passes there; it
  // guards the transport's queue, which also reads each mutation's token as it leaves.
  it("sends mutations in order across a token change, each with the token read as it leaves", async () => {
    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          const arrivals = yield* Queue.unbounded<{
            readonly authorization: string | undefined;
            readonly answer: Deferred.Deferred<FakeConvex.Reply>;
          }>();

          yield* fake.handle("test:write", (request) =>
            Effect.gen(function* () {
              const reply = yield* Deferred.make<FakeConvex.Reply>();

              yield* Queue.offer(arrivals, { authorization: request.authorization, answer: reply });

              return yield* Deferred.await(reply);
            }),
          );

          const context = yield* Layer.build(ConvexTransport.layerHttp(fake.url));
          const transport = Context.get(context, ConvexTransport.ConvexTransport);
          const token = { current: "first" };
          const attached: Array<string | undefined> = [];

          yield* transport.setAuth(() => Promise.resolve(issuedOf(token.current)), Option.none());

          const first = yield* Effect.forkChild(
            transport.call("mutation", "test:write", { n: 1 }, (sent) => {
              attached.push(tokenSent(sent));
            }),
          );

          const held = yield* Queue.take(arrivals);

          token.current = "second";

          const second = yield* Effect.forkChild(
            transport.call("mutation", "test:write", { n: 2 }, (sent) => {
              attached.push(tokenSent(sent));
            }),
          );

          const overtook = yield* Queue.take(arrivals).pipe(
            Effect.timeoutOption(Duration.millis(200)),
          );

          yield* Deferred.succeed(held.answer, Reply.Success({ value: null }));

          const next = Option.isSome(overtook) ? overtook.value : yield* Queue.take(arrivals);

          yield* Deferred.succeed(next.answer, Reply.Success({ value: null }));
          yield* Fiber.join(first);
          yield* Fiber.join(second);

          return {
            overtook: Option.isSome(overtook),
            bearers: [held.authorization, next.authorization],
            attached,
          };
        }),
      ),
    );

    expect(outcome).toStrictEqual({
      overtook: false,
      bearers: ["Bearer first", "Bearer second"],
      attached: ["first", "second"],
    });
  });
});

describe("the WebSocket connection", () => {
  it("never names a token other than the one a call carried, as when it is queued during reauthentication", async () => {
    const t1 = jwtIssuedAt(Date.now(), 3600, "ada|session-a");
    const t2 = jwtIssuedAt(Date.now(), 5400, "ada|session-a");
    const t3 = jwtIssuedAt(Date.now(), 7200, "ada|session-a");

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply("test:warm", Reply.Success({ value: null }));
          yield* fake.reply("test:queued", Reply.Success({ value: null }));
          const context = yield* Layer.build(ConvexTransport.layerWebSocket(fake.url));
          const transport = Context.get(context, ConvexTransport.ConvexTransport);
          const renewing = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const fetched = { count: 0 };
          const services = yield* Effect.context();

          // The third token, fetched as the connection reauthenticates, waits until released.
          yield* transport.setAuth(() => {
            fetched.count += 1;
            const generation = fetched.count;
            const token = [t1, t2][generation - 1] ?? t3;
            const issued = { token, session: Option.some("ada|session-a"), generation };

            return generation < 3
              ? Promise.resolve(issued)
              : Effect.runPromiseWith(services)(
                  Deferred.succeed(renewing, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(issued),
                  ),
                );
          }, Option.some("ada|session-a"));
          yield* fake.acceptedTokens.pipe(
            Effect.repeat({
              until: (accepted) => accepted.includes(t2),
              schedule: Schedule.spaced("5 millis"),
            }),
            Effect.timeout(Duration.seconds(5)),
          );
          yield* transport.call("query", "test:warm", {});
          yield* fake.rejectAcceptedTokens;
          yield* Deferred.await(renewing);

          const attached: Array<string | undefined> = [];

          const query = yield* Effect.forkChild(
            transport.call("query", "test:queued", {}, (sent) => {
              attached.push(tokenSent(sent));
            }),
          );

          yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(query);

          return {
            attached,
            sent: (yield* fake.requestsTo("test:queued")).map((request) => request.authorization),
          };
        }),
      ),
    );

    // The call left while the connection was fetching a token and went out with the next one.
    expect(outcome).toStrictEqual({ attached: ["unsettled"], sent: [`Bearer ${t3}`] });
  });
});

describe("connection", () => {
  it("tells when the socket opens and when it drops", async () => {
    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply("account:viewer", Reply.Success({ value: "answered" }));
          const context = yield* Layer.build(ConvexTransport.layerWebSocket(fake.url));
          const connection = Context.get(context, ConvexTransport.ConvexTransport);
          const states = yield* Queue.unbounded<ConvexTransport.ConnectionState>();

          yield* connection.connection.pipe(
            Stream.runForEach((state) => Queue.offer(states, state)),
            Effect.forkScoped,
          );

          const until = (connected: boolean) =>
            Queue.take(states).pipe(
              Effect.repeat({ until: (state) => state.connected === connected }),
              Effect.timeout(Duration.seconds(10)),
            );

          yield* connection.call("query", "account:viewer", { ask: 1 });
          const opened = yield* until(true);

          yield* fake.reply("account:viewer", Reply.Drop());
          yield* connection
            .call("query", "account:viewer", { ask: 2 })
            .pipe(Effect.timeoutOption(Duration.millis(500)));
          const dropped = yield* until(false);

          return { opened, dropped };
        }),
      ),
    );

    expect(seen).toEqual({
      opened: { connected: true, pendingMutations: 0, waitingSince: null },
      dropped: { connected: false, pendingMutations: 0, waitingSince: null },
    });
  }, 20_000);

  it("reports nothing for a connection that opens per request", async () => {
    const heard = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply("account:viewer", Reply.Success({ value: "answered" }));
          const context = yield* Layer.build(ConvexTransport.layerHttp(fake.url));
          const connection = Context.get(context, ConvexTransport.ConvexTransport);

          yield* connection.call("query", "account:viewer", {});

          return yield* connection.connection.pipe(
            Stream.runCollect,
            Effect.timeoutOption(Duration.millis(300)),
          );
        }),
      ),
    );

    expect(Option.isNone(heard)).toBe(true);
  });
});

describe("clientTokenFetchers", () => {
  it("never asks a retired fetcher's source again", async () => {
    const fetchers = clientTokenFetchers();
    const installed: Array<AuthTokenFetcher> = [];
    let asked = 0;

    await fetchers.install(
      () => {
        asked += 1;

        return Promise.resolve(issuedOf("token"));
      },
      Option.none(),
      (given) => {
        if (given !== null) installed.push(given);
      },
    );
    await fetchers.install(null, Option.none(), () => undefined);

    const [retired] = installed;

    if (retired === undefined) throw new Error("A source gives a fetcher");

    expect(await retired({ forceRefreshToken: false })).toBeNull();
    expect(await retired({ forceRefreshToken: true })).toBeNull();
    expect(asked).toBe(0);
  });

  it("keeps installing after one install fails, as on a client the app already closed", async () => {
    const fetchers = clientTokenFetchers();
    const applied: Array<AuthTokenFetcher | null> = [];

    const failed = fetchers.install(null, Option.none(), () => {
      throw new Error("ConvexReactClient has already been closed.");
    });

    await expect(failed).rejects.toThrow("already been closed");
    await fetchers.install(null, Option.none(), (given) => {
      applied.push(given);
    });

    expect(applied).toStrictEqual([null]);
  });

  it("compares a refreshed token with the newest fetch's answer, the only one the client keeps", async () => {
    // The client keeps only the answer of the fetch it started last; an older one still out
    // when a newer one starts is discarded when it lands.
    const answers: Array<(issued: ConvexTransport.IssuedToken) => void> = [];
    let asked = 0;

    const installed: Array<AuthTokenFetcher> = [];

    await clientTokenFetchers().install(
      () => {
        asked += 1;

        return new Promise((resolve) => {
          answers.push(resolve);
        });
      },
      Option.none(),
      (given) => {
        if (given !== null) installed.push(given);
      },
    );

    const [fetcher] = installed;

    if (fetcher === undefined) throw new Error("A source gives a fetcher");
    const discarded = fetcher({ forceRefreshToken: true });
    const kept = fetcher({ forceRefreshToken: true });

    answers[1]?.(issuedOf("token-2"));
    expect(await kept).toBe("token-2");
    answers[0]?.(issuedOf("token-3"));
    expect(await discarded).toBe("token-3");

    // The client holds token-2, so token-3 is new to it and comes back without asking again.
    const next = fetcher({ forceRefreshToken: true });

    answers[2]?.(issuedOf("token-3"));

    const answer = await Promise.race([
      next,
      new Promise((resolve) => {
        setTimeout(() => {
          resolve("asked again");
        }, 500);
      }),
    ]);

    expect(answer).toBe("token-3");
    expect(asked).toBe(3);
  });
});

describe("translateFailure", () => {
  it("turns ConvexError data into the command error for its code", () => {
    const error = translateFailure(
      "rooms:play",
      new ConvexError({ code: "conflict", message: "The room changed" }),
    );

    expect(error).toMatchObject({ _tag: "Conflict", message: "The room changed" });
  });

  it("reports ConvexError data without a known code as a protocol error", () => {
    expect(translateFailure("x:y", new ConvexError({ code: "nope", message: "?" }))).toMatchObject({
      _tag: "ProtocolError",
    });
  });

  it("treats Convex rejecting the token as a signed-out session", () => {
    const rejected = new Error(
      JSON.stringify({ code: "Unauthenticated", message: "Could not verify OIDC token claim" }),
    );

    expect(translateFailure("account:viewer", rejected)).toMatchObject({ _tag: "Unauthenticated" });
  });

  it("reports an argument that is not an ID of its table as not found", () => {
    const overHttp = new Error(
      '[Request ID: 55c324b842b35e1b] Server Error\nArgumentValidationError: Value does not match validator.\nPath: .titleId\nValue: "nope"\nValidator: v.id("titles")\n\n',
    );

    const overWebSocket = new Error(
      '[CONVEX Q(titles:get)] [Request ID: 8d858a8ee2675929] Server Error\nArgumentValidationError: Value does not match validator.\nPath: .profileId\nValue: "nope"\nValidator: v.id("profiles")\n\n\n  Called by client',
    );

    const fromAnotherTable = new Error(
      '[Request ID: af9a287f7de12fe1] Server Error\nArgumentValidationError: Found ID "md72x7j3s82e23sy3q1h1y2r7d8g7jvw" from table `profiles`, which does not match the table name in validator `v.id("titles")`.Path: .titleId\n\n',
    );

    expect(translateFailure("titles:get", overHttp)).toMatchObject({
      _tag: "NotFound",
      message: "No such item: nothing has that ID",
    });
    expect(translateFailure("titles:get", overWebSocket)).toMatchObject({
      _tag: "NotFound",
      message: "No such item: nothing has that ID",
    });
    expect(translateFailure("titles:get", fromAnotherTable)).toMatchObject({
      _tag: "NotFound",
      message: "No such item: nothing has that ID",
    });
  });

  it("keeps other argument failures and crashes internal", () => {
    const badNumber = new Error(
      '[Request ID: 1] Server Error\nArgumentValidationError: Value does not match validator.\nPath: .limit\nValue: "x"\nValidator: v.number()\n\n',
    );

    const crashMentioningIds = new Error(
      '[Request ID: 1] Server Error\nUncaught Error: expected Validator: v.id("titles")',
    );

    expect(translateFailure("x:y", badNumber)).toMatchObject({ _tag: "Internal" });
    expect(translateFailure("x:y", crashMentioningIds)).toMatchObject({ _tag: "Internal" });
  });

  it("separates crashed functions from network failures", () => {
    expect(translateFailure("x:y", new Error("[Request ID: 1] Server Error"))).toMatchObject({
      _tag: "Internal",
    });
    expect(translateFailure("x:y", new TypeError("fetch failed"))).toMatchObject({
      _tag: "TransportError",
    });
  });
});

/** A value as Convex's client hands it over: `jsonToConvex` of what the server sent. */
const fromServer = (value: Value): Value => jsonToConvex(convexToJson(value));

const END = { end: "of this subscription" };

/** How many results a subscription passes on when its client reports `first`, then `second`. */
const passedOn = (first: Value, second: Value) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const transport = yield* ConvexTransport.make({
        call: () => Promise.reject(new Error("no calls here")),
        subscribe: (_path, _args, onValue) => {
          onValue(first);
          onValue(second);
          onValue(END);

          return () => undefined;
        },
        setAuth: () => Promise.resolve(),
        authenticated: () => Promise.resolve("none"),
        connection: () => () => undefined,
        close: () => Promise.resolve(),
      });

      const passed = yield* transport.subscribe("x:y", {}).pipe(
        Stream.takeUntil((value) => value === END),
        Stream.runCollect,
      );

      return passed.length - 1;
    }),
  );

class Point {
  x = 0;
}

/** A `Point` holding `x`: an object with fields like a plain one's but a class's prototype. */
const point = (x: number): Value => {
  const value = { x };

  Object.setPrototypeOf(value, Point.prototype);

  return value;
};

const bytes = (...octets: ReadonlyArray<number>) => fromServer(new Uint8Array(octets).buffer);

const samePoint = point(1);

const sameBytes = bytes(1, 2, 3);

describe("a subscription's repeated results", () => {
  it.each([
    ["the same object with its keys in another order", { a: 1, b: [2, 3] }, { b: [2, 3], a: 1 }],
    ["equal nested arrays", { rows: [[1, 2], [3]] }, { rows: [[1, 2], [3]] }],
    ["equal nulls, booleans, numbers, and strings", [null, true, 1.5, "é"], [null, true, 1.5, "é"]],
    ["NaN again", fromServer(Number.NaN), fromServer(Number.NaN)],
    ["an equal bigint", fromServer(2n ** 60n), fromServer(2n ** 60n)],
    ["the very same class instance", samePoint, samePoint],
    ["the very same bytes", sameBytes, sameBytes],
  ])("passes on once: %s", async (_, first, second) => {
    expect(await passedOn(first, second)).toBe(1);
  });

  it.each([
    ["a missing key against null", { a: 1 }, { a: 1, b: null }],
    ["a change deep inside", { rows: [{ name: "a" }] }, { rows: [{ name: "b" }] }],
    ["nested arrays split another way", [[1, 2]], [[1], [2]]],
    ["an empty array against an empty object", [], {}],
    ["an array against an object with its indexes as keys", ["a"], { 0: "a" }],
    ["a string against a number", "1", 1],
    ["-0 against 0", fromServer(-0), fromServer(0)],
    ["bigints one apart", fromServer(2n ** 60n), fromServer(2n ** 60n + 1n)],
    ["a bigint against the number it equals", fromServer(1n), 1],
    ["bytes of one length with other content", bytes(1, 2, 3), bytes(9, 9, 9)],
    ["equal bytes in two buffers", bytes(1, 2, 3), bytes(1, 2, 3)],
    ["two class instances with equal fields", point(1), point(1)],
  ])("passes on twice: %s", async (_, first, second) => {
    expect(await passedOn(first, second)).toBe(2);
  });
});
