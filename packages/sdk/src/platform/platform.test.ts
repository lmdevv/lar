import { Brand, Context, Deferred, Effect, Layer, Predicate, Redacted, Schedule } from "effect";
import type { Scope } from "effect";
import { describe, expect, it, vi } from "vitest";

import { Forbidden, Unauthenticated } from "@lar-media/contracts/errors";

import { TransportError } from "../sdk-errors";
import * as FakeConvex from "../testing/fake-convex";
import { jwtExpiringAt, jwtIssuedAt, Reply } from "../testing/fake-convex";
import * as TokenStorage from "../token-storage";
import * as Platform from "./platform";
import { createPlatform } from "./promise";
import type { Id } from "./command";

const TOKEN = jwtExpiringAt(Date.now() + 3_600_000, "user-1|session-1");

const signedIn = Reply.Success({ value: { tokens: { token: TOKEN, refreshToken: "refresh-1" } } });

const SERVER = { name: "Lar", version: "0.2.0", hasOwner: true };

const withPlatform = <A, E>(
  body: (
    platform: Platform.Interface,
    fake: FakeConvex.FakeConvex,
  ) => Effect.Effect<A, E, Scope.Scope>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* FakeConvex.make;

        const context = yield* Layer.build(
          Platform.layer({
            url: fake.url,
            connection: "http",
            storage: TokenStorage.layerMemory,
            signIn: Platform.SignInRoute.Boundary({ url: fake.signInUrl }),
          }),
        );

        return yield* body(Context.get(context, Platform.Platform), fake);
      }),
    ),
  );

const RENEWED = jwtExpiringAt(Date.now() + 7_200_000, "user-1|session-1");

const refusedAfterSignIn = (refresh: Reply) =>
  withPlatform((platform, fake) =>
    Effect.gen(function* () {
      yield* fake.handle("auth:signIn", (request) =>
        Effect.succeed(Predicate.hasProperty(request.args, "refreshToken") ? refresh : signedIn),
      );
      yield* fake.reply(
        "core/accounts/me:changePassword",
        Reply.Failure({ code: "unauthenticated", message: "Wrong password" }),
      );
      yield* platform.session.signIn(
        Platform.Credentials.Password({ username: "ada", password: Redacted.make("secret") }),
      );

      const failure = yield* Effect.flip(
        platform.core.accounts.me.changePassword({
          currentPassword: "wrong",
          newPassword: "new-password",
        }),
      );

      return {
        failure,
        status: yield* platform.session.currentStatus,
        calls: (yield* fake.requestsTo("core/accounts/me:changePassword")).length,
        signIns: (yield* fake.requestsTo("auth:signIn")).map((request) => request.args),
      };
    }),
  );

/** A server report whose one capability gives `reason`. */
const reportGiving = (reason: string) => ({
  version: "0.9.0",
  activeStreams: 1,
  runsAwaitingExit: 0,
  startedAt: 1_760_000_000_000,
  reportedAt: 1_760_000_060_000,
  transcoding: {
    build: { version: "9.0.2", kernel: "6.18.63", checkedAt: 1_760_000_000_000 },
    devices: [],
    capabilities: [
      {
        key: "encode.qsv:h264/8/cbr",
        domain: "qsv",
        status: "verified",
        source: "probe",
        checkedAt: 1_760_000_000_000,
        reason,
        quarantineEndsAt: null,
      },
    ],
  },
});

describe("Platform", () => {
  it("runs a command as the method at its name's path", async () => {
    const answer = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* fake.reply("core/server:info", Reply.Success({ value: SERVER }));

        const info = yield* platform.core.server.info();
        const requests = yield* fake.requestsTo("core/server:info");

        return { info, requests: requests.map((request) => [request.kind, request.args]) };
      }),
    );

    expect(answer).toStrictEqual({ info: SERVER, requests: [["query", {}]] });
  });

  it("fails with a protocol error when the answer does not match the command", async () => {
    const failure = await withPlatform((platform, fake) =>
      fake
        .reply("core/server:info", Reply.Success({ value: { name: 7 } }))
        .pipe(Effect.andThen(Effect.flip(platform.core.server.info()))),
    );

    expect(failure).toMatchObject({ _tag: "ProtocolError", operation: "core.server.info" });
  });

  it("reads a server report whose capability gives a reason a newer server added", async () => {
    const read = await withPlatform((platform, fake) =>
      Effect.forEach(["passed", "driver-reset"], (reason) =>
        fake
          .reply("core/server:status", Reply.Success({ value: reportGiving(reason) }))
          .pipe(Effect.andThen(platform.core.server.status())),
      ),
    );

    expect(read).toStrictEqual([reportGiving("passed"), reportGiving("driver-reset")]);
  });

  it("turns each refusal into its tagged error", async () => {
    const failures = await withPlatform((platform, fake) =>
      Effect.forEach(["forbidden", "unauthenticated"] as const, (code) =>
        fake
          .reply("core/auth/sessions:endAll", Reply.Failure({ code, message: code }))
          .pipe(
            Effect.andThen(Effect.flip(platform.core.auth.sessions.endAll({ keepCurrent: true }))),
          ),
      ),
    );

    expect(failures).toMatchObject([
      { _tag: "Forbidden", message: "forbidden" },
      { _tag: "Unauthenticated", message: "unauthenticated" },
    ]);
  });

  describe("a command refused as unauthenticated", () => {
    it("shows signed out at once when the server refuses the refresh", async () => {
      expect(await refusedAfterSignIn(Reply.Success({ value: { tokens: null } }))).toMatchObject({
        failure: { _tag: "Unauthenticated", message: "Wrong password" },
        status: "signedOut",
        calls: 1,
        signIns: [
          { provider: "password", params: { username: "ada", password: "secret" } },
          { refreshToken: "refresh-1" },
        ],
      });
    });

    it("stays signed in without repeating the call when the refresh renews the session", async () => {
      const renewed = Reply.Success({
        value: { tokens: { token: RENEWED, refreshToken: "refresh-2" } },
      });

      expect(await refusedAfterSignIn(renewed)).toMatchObject({
        failure: { _tag: "Unauthenticated" },
        status: "signedIn",
        calls: 1,
      });
    });

    it("stays signed in when the refresh cannot reach the server", async () => {
      expect(await refusedAfterSignIn(Reply.Drop())).toMatchObject({
        failure: { _tag: "Unauthenticated" },
        status: "signedIn",
        calls: 1,
      });
    });

    it("applies the same rule to another server's refusal, once, and leaves other failures alone", async () => {
      const answer = await withPlatform((platform, fake) =>
        Effect.gen(function* () {
          yield* fake.handle("auth:signIn", (request) =>
            Effect.succeed(
              Predicate.hasProperty(request.args, "refreshToken")
                ? Reply.Success({ value: { tokens: null } })
                : signedIn,
            ),
          );
          yield* platform.session.signIn(
            Platform.Credentials.Password({ username: "ada", password: Redacted.make("secret") }),
          );

          const forbidden = yield* Effect.flip(
            platform.session.refreshOnRefusal(() =>
              Effect.fail(new Forbidden({ message: "Admins only" })),
            ),
          );

          const unreachable = yield* Effect.flip(
            platform.session.refreshOnRefusal(() =>
              Effect.fail(new TransportError({ operation: "logs", message: "down", cause: null })),
            ),
          );

          const afterForbidden = yield* platform.session.currentStatus;

          const refused = yield* Effect.flip(
            platform.session.refreshOnRefusal(() =>
              Effect.fail(new Unauthenticated({ message: "This session has ended" })),
            ),
          );

          return {
            forbidden,
            unreachable,
            afterForbidden,
            refused,
            status: yield* platform.session.currentStatus,
            refreshes: (yield* fake.requestsTo("auth:signIn")).filter((request) =>
              Predicate.hasProperty(request.args, "refreshToken"),
            ).length,
          };
        }),
      );

      expect(answer).toMatchObject({
        forbidden: { _tag: "Forbidden" },
        unreachable: { _tag: "TransportError" },
        afterForbidden: "signedIn",
        refused: { _tag: "Unauthenticated" },
        status: "signedOut",
        refreshes: 1,
      });
    });

    it("asks for no refresh while signed out", async () => {
      const answer = await withPlatform((platform, fake) =>
        Effect.gen(function* () {
          yield* fake.reply(
            "core/auth/sessions:current",
            Reply.Failure({ code: "unauthenticated", message: "Sign in first" }),
          );

          const failure = yield* Effect.flip(platform.core.auth.sessions.current());

          return { failure, refreshes: (yield* fake.requestsTo("auth:signIn")).length };
        }),
      );

      expect(answer).toMatchObject({ failure: { _tag: "Unauthenticated" }, refreshes: 0 });
    });
  });

  it("refuses arguments the command does not take before sending them", async () => {
    const answer = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip(
          platform.core.auth.apiKeys.create({ name: "ci", scopes: [], expiresInDays: Number.NaN }),
        );

        return { failure, sent: (yield* fake.requestsTo("core/auth/apiKeys:create")).length };
      }),
    );

    expect(answer).toMatchObject({ failure: { _tag: "InvalidArgs" }, sent: 0 });
  });

  it("signs in with a username and password and calls as that session", async () => {
    const answer = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* fake.reply("auth:signIn", signedIn);
        yield* fake.reply(
          "core/auth/sessions:current",
          Reply.Success({
            value: {
              userId: "user-1",
              username: "ada",
              displayName: null,
              role: "member",
              sessionId: "session-1",
              kind: "password",
              scopes: ["account"],
              device: null,
            },
          }),
        );
        yield* fake.reply("core/auth/sessions:end", Reply.Success({ value: null }));

        yield* platform.session.signIn(
          Platform.Credentials.Password({ username: "ada", password: Redacted.make("secret") }),
        );

        const me = yield* platform.core.auth.sessions.current();

        yield* platform.core.auth.sessions.end({ sessionId: me.sessionId });

        return {
          status: yield* platform.session.currentStatus,
          signIns: (yield* fake.requestsTo("auth:signIn")).map((request) => request.args),
          ended: (yield* fake.requestsTo("core/auth/sessions:end")).map((request) => [
            request.args,
            request.authorization,
          ]),
        };
      }),
    );

    expect(answer).toStrictEqual({
      status: "signedIn",
      signIns: [{ provider: "password", params: { username: "ada", password: "secret" } }],
      ended: [[{ sessionId: "session-1" }, `Bearer ${TOKEN}`]],
    });
  });

  it("signs in with an API key through the apiKey provider", async () => {
    const signIns = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* fake.reply("auth:signIn", signedIn);
        yield* platform.session.signIn(
          Platform.Credentials.ApiKey({ key: Redacted.make("mk_1.secret") }),
        );

        return (yield* fake.requestsTo("auth:signIn")).map((request) => request.args);
      }),
    );

    expect(signIns).toStrictEqual([{ provider: "apiKey", params: { key: "mk_1.secret" } }]);
  });

  it("sends setup, both invite kinds, and reset sign-ins to their own providers", async () => {
    const signIns = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* fake.reply("auth:signIn", signedIn);

        yield* Effect.forEach(
          [
            Platform.Credentials.Setup({ username: "ada", password: Redacted.make("secret") }),
            Platform.Credentials.Invite({
              code: Redacted.make("mi_1.secret"),
              username: "bo",
              password: Redacted.make("secret"),
            }),
            Platform.Credentials.SignInInvite({ code: Redacted.make("mi_2.secret") }),
            Platform.Credentials.Reset({
              code: Redacted.make("mr_1.secret"),
              password: Redacted.make("secret"),
            }),
          ],
          platform.session.signIn,
        );

        return (yield* fake.requestsTo("auth:signIn")).map((request) => request.args);
      }),
    );

    expect(signIns).toStrictEqual([
      { provider: "setup", params: { username: "ada", password: "secret" } },
      { provider: "invite", params: { code: "mi_1.secret", username: "bo", password: "secret" } },
      { provider: "invite", params: { code: "mi_2.secret" } },
      { provider: "reset", params: { code: "mr_1.secret", password: "secret" } },
    ]);
  });

  it("waits for a device's approval, then signs it in", async () => {
    const answer = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        let polls = 0;

        yield* fake.reply(
          "core/auth/deviceCodes:start",
          Reply.Success({
            value: {
              deviceCode: "dc_1.secret",
              userCode: "BCDF-GHJK",
              expiresAt: Date.now() + 600_000,
              intervalSeconds: 0,
            },
          }),
        );
        yield* fake.handle("auth:signIn", () => {
          polls += 1;

          return Effect.succeed(
            polls < 3 ? Reply.Failure({ code: "pending", message: "Waiting" }) : signedIn,
          );
        });

        const pending = yield* platform.session.startDeviceSignIn("Lar CLI");

        yield* pending.complete;

        return {
          userCode: pending.userCode,
          status: yield* platform.session.currentStatus,
          started: (yield* fake.requestsTo("core/auth/deviceCodes:start")).map(
            (request) => request.args,
          ),
          polls: (yield* fake.requestsTo("auth:signIn")).map((request) => request.args),
        };
      }),
    );

    const poll = { provider: "deviceCode", params: { deviceCode: "dc_1.secret" } };

    expect(answer).toStrictEqual({
      userCode: "BCDF-GHJK",
      status: "signedIn",
      started: [{ clientName: "Lar CLI" }],
      polls: [poll, poll, poll],
    });
  });

  it("stops waiting for a device once its code is denied", async () => {
    const refusal = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* fake.reply(
          "core/auth/deviceCodes:start",
          Reply.Success({
            value: {
              deviceCode: "dc_1.secret",
              userCode: "BCDF-GHJK",
              expiresAt: Date.now() + 600_000,
              intervalSeconds: 0,
            },
          }),
        );
        yield* fake.reply("auth:signIn", Reply.Failure({ code: "denied", message: "Denied" }));

        const pending = yield* platform.session.startDeviceSignIn("Lar CLI");

        return yield* Effect.flip(pending.complete);
      }),
    );

    expect(refusal).toMatchObject({ _tag: "DeviceSignInRefused", state: "denied" });
  });

  it("ends the wait when the server says the device code expired", async () => {
    const refusal = await withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* fake.reply(
          "core/auth/deviceCodes:start",
          Reply.Success({
            value: {
              deviceCode: "dc_1.secret",
              userCode: "BCDF-GHJK",
              expiresAt: 0,
              intervalSeconds: 0,
            },
          }),
        );
        yield* fake.reply("auth:signIn", Reply.Failure({ code: "expired", message: "Expired" }));

        const pending = yield* platform.session.startDeviceSignIn("Lar CLI");

        return yield* Effect.flip(pending.complete);
      }),
    );

    expect(refusal).toMatchObject({ _tag: "DeviceSignInRefused", state: "expired" });
  });
});

describe("createPlatform", () => {
  it("stops waiting for a device sign-in once its signal aborts, and signs nothing in", async () => {
    const stop = new AbortController();

    const answer = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply(
            "core/auth/deviceCodes:start",
            Reply.Success({
              value: {
                deviceCode: "dc_1.secret",
                userCode: "BCDF-GHJK",
                expiresAt: Date.now() + 600_000,
                intervalSeconds: 0,
              },
            }),
          );
          yield* fake.reply("auth:signIn", Reply.Failure({ code: "pending", message: "Waiting" }));

          const platform = yield* Effect.acquireRelease(
            Effect.sync(() =>
              createPlatform({ url: fake.url, signInUrl: fake.signInUrl, connection: "http" }),
            ),
            (opened) => Effect.promise(() => opened.dispose()),
          );

          const pending = yield* Effect.promise(() =>
            platform.session.startDeviceSignIn("Chrome on Linux"),
          );

          const done = pending.complete({ signal: stop.signal }).then(
            () => "signed in",
            () => "rejected",
          );

          yield* fake.requestsTo("auth:signIn").pipe(
            Effect.repeat({
              schedule: Schedule.spaced("5 millis"),
              until: (requests) => requests.length >= 2,
            }),
          );
          stop.abort();

          const outcome = yield* Effect.promise(() => done);

          // A poll already sent when the signal aborted may still reach the server.
          yield* Effect.sleep("50 millis");

          const polled = (yield* fake.requestsTo("auth:signIn")).length;

          yield* Effect.sleep("150 millis");

          return {
            outcome,
            status: yield* Effect.promise(() => platform.session.status()),
            pollsAfter: (yield* fake.requestsTo("auth:signIn")).length - polled,
          };
        }),
      ),
    );

    expect(answer).toStrictEqual({ outcome: "rejected", status: "signedOut", pollsAfter: 0 });
  });

  it("shows a query's answer once when the server runs it again for a refreshed token", async () => {
    const refresh = Deferred.makeUnsafe<void>();

    const answered = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          // Convex confirms the token a connection starts with, then fetches a fresh one at once;
          // this server answers that refresh only once the query has answered.
          yield* fake.handle("auth:signIn", (request) =>
            Predicate.hasProperty(request.args, "refreshToken")
              ? Effect.as(
                  Deferred.await(refresh),
                  Reply.Success({
                    value: {
                      tokens: {
                        token: jwtIssuedAt(Date.now() + 60_000, 3600, "user-1|session-1"),
                        refreshToken: "refresh-2",
                      },
                    },
                  }),
                )
              : Effect.succeed(signedIn),
          );
          yield* fake.reply("core/server:info", Reply.Success({ value: SERVER }));

          const platform = createPlatform({
            url: fake.url,
            signInUrl: fake.signInUrl,
            connection: "websocket",
          });

          const { states, stop } = yield* Effect.promise(async () => {
            await platform.session.signInWithPassword({ username: "ada", password: "secret" });

            const watch = platform.core.server.info.watch();
            const shown = [watch.getSnapshot()];
            const leave = watch.subscribe(() => shown.push(watch.getSnapshot()));

            await vi.waitFor(() => expect(watch.getSnapshot().status).toBe("success"));

            return { states: shown, stop: leave };
          });

          yield* Deferred.succeed(refresh, undefined);

          // The server runs the query again as the fresh token's identity, answering the same.
          const ran = yield* fake.requestsTo("core/server:info").pipe(
            Effect.repeat({
              schedule: Schedule.spaced("20 millis"),
              until: (requests) => requests.length >= 2,
            }),
          );

          yield* Effect.sleep("200 millis");
          stop();
          yield* Effect.promise(() => platform.dispose());

          return {
            seen: states.filter((state) => state.status !== "loading"),
            accepted: (yield* fake.acceptedTokens).length,
            ran: ran.length,
          };
        }),
      ),
    );

    expect(answered).toStrictEqual({
      seen: [{ status: "success", data: SERVER }],
      accepted: 2,
      ran: 2,
    });
  }, 20_000);

  it("runs commands as Promise methods that reject with tagged errors", async () => {
    const answer = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply("core/server:info", Reply.Success({ value: SERVER }));
          yield* fake.reply(
            "core/auth/sessions:endAll",
            Reply.Failure({ code: "forbidden", message: "This session lacks the account scope" }),
          );

          const platform = createPlatform({
            url: fake.url,
            signInUrl: fake.signInUrl,
            connection: "http",
          });

          return yield* Effect.promise(async () => {
            const info = await platform.core.server.info();

            const refused = await platform.core.auth.sessions.endAll({ keepCurrent: false }).then(
              () => null,
              (error: Error) => error,
            );

            const watch = platform.core.server.info.watch();

            const watched = await new Promise((resolve) => {
              const stop = watch.subscribe(() => {
                const state = watch.getSnapshot();

                if (state.status !== "loading") {
                  stop();
                  resolve(state);
                }
              });
            });

            await platform.dispose();

            return { info, refused, watched };
          });
        }),
      ),
    );

    expect(answer).toMatchObject({
      info: SERVER,
      refused: { _tag: "Forbidden", message: "This session lacks the account scope" },
      watched: { status: "success", data: SERVER },
    });
  });

  it("hands a preloaded answer to the next watch on one subscription, until another person signs in", async () => {
    const other = jwtExpiringAt(Date.now() + 3_600_000, "user-2|session-2");

    const seen = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;
          const signIns = { count: 0 };

          yield* fake.handle("auth:signIn", () =>
            Effect.sync(() => {
              signIns.count += 1;

              return Reply.Success({
                value: {
                  tokens: {
                    token: signIns.count === 1 ? TOKEN : other,
                    refreshToken: `refresh-${signIns.count}`,
                  },
                },
              });
            }),
          );
          yield* fake.reply("core/server:info", Reply.Success({ value: SERVER }));

          const platform = createPlatform({
            url: fake.url,
            signInUrl: fake.signInUrl,
            connection: "websocket",
          });

          const shown = yield* Effect.promise(async () => {
            await platform.session.signInWithPassword({ username: "ada", password: "secret" });
            await platform.core.server.info.preload();

            const watch = platform.core.server.info.watch();
            const handedOver = watch.getSnapshot();
            const leave = watch.subscribe(() => undefined);

            leave();
            await platform.session.signInWithPassword({ username: "grace", password: "secret" });

            return { handedOver, afterSignIn: platform.core.server.info.watch().getSnapshot() };
          });

          const peak = yield* fake.peakSubscriptions("core/server:info");

          yield* Effect.promise(() => platform.dispose());

          return { ...shown, peak };
        }),
      ),
    );

    expect(seen).toStrictEqual({
      handedOver: { status: "success", data: SERVER },
      afterSignIn: { status: "loading" },
      peak: 1,
    });
  }, 20_000);
});

describe("opening a tile", () => {
  it("sends the tile provider the device, the person, and the proof given", async () => {
    const ada = Brand.nominal<Id<"users">>()("user-1");
    const approvalId = Brand.nominal<Id<"tileApprovals">>()("approval-1");

    const signIns = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fake = yield* FakeConvex.make;

          yield* fake.reply("auth:signIn", signedIn);

          const platform = createPlatform({
            url: fake.url,
            signInUrl: fake.signInUrl,
            connection: "http",
          });

          yield* Effect.promise(async () => {
            await platform.session.openTile({ device: "dv_1.secret", userId: ada });
            await platform.session.openTile({
              device: "dv_1.secret",
              userId: ada,
              proof: { kind: "password", by: ada, password: "secret" },
            });
            await platform.session.openTile({
              device: "dv_1.secret",
              userId: ada,
              proof: { kind: "code", by: ada, code: "1234" },
            });
            await platform.session.openTile({
              device: "dv_1.secret",
              userId: ada,
              proof: { kind: "approval", approvalId },
            });
            await platform.dispose();
          });

          return (yield* fake.requestsTo("auth:signIn")).map((request) => request.args);
        }),
      ),
    );

    const tile = { provider: "tile", params: { device: "dv_1.secret", userId: "user-1" } };

    expect(signIns).toStrictEqual([
      tile,
      {
        ...tile,
        params: { ...tile.params, proof: { kind: "password", by: "user-1", password: "secret" } },
      },
      { ...tile, params: { ...tile.params, proof: { kind: "code", by: "user-1", code: "1234" } } },
      {
        ...tile,
        params: { ...tile.params, proof: { kind: "approval", approvalId: "approval-1" } },
      },
    ]);
  });
});
