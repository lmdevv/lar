import { createServer } from "node:http";

import { BackupId } from "@lar-media/contracts/ids";
import { Brand, Deferred, Effect, Predicate, Schedule } from "effect";
import type { Scope } from "effect";
import { describe, expect, it, vi } from "vitest";

import { createMediaServer } from "../media-server";
import * as FakeConvex from "../testing/fake-convex";
import { jwtExpiringAt, Reply } from "../testing/fake-convex";
import type { Id } from "./command";
import { createPlatform } from "./promise";
import type { PlatformSdk } from "./promise";
import { waitingChanges } from "./waiting-changes";

const DONE = Reply.Success({ value: null });

const STATION = "00000000-0000-4000-8000-000000000001";

const itemId = Brand.nominal<Id<"playQueueEntries">>()("entry-1");

const sessionOf = (person: string) =>
  Reply.Success({
    value: {
      tokens: {
        token: jwtExpiringAt(Date.now() + 3_600_000, `${person}|session-of-${person}`),
        refreshToken: `refresh-${person}`,
      },
    },
  });

/** A function of the fake server that answers a call only once `answer` says with what. */
const held = (fake: FakeConvex.FakeConvex, path: string) =>
  Effect.gen(function* () {
    const reply = yield* Deferred.make<Reply>();

    yield* fake.handle(path, () => Deferred.await(reply));

    return { answer: (value: Reply) => Deferred.succeed(reply, value) };
  });

const withPlatform = <A>(
  body: (
    platform: PlatformSdk,
    fake: FakeConvex.FakeConvex,
  ) => Effect.Effect<A, never, Scope.Scope>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fake = yield* FakeConvex.make;

        const platform = yield* Effect.acquireRelease(
          Effect.sync(() =>
            createPlatform({ url: fake.url, signInUrl: fake.signInUrl, connection: "http" }),
          ),
          (opened) => Effect.promise(() => opened.dispose()),
        );

        return yield* body(platform, fake);
      }),
    ),
  );

/** Waits until the server has the call to `path`, so what follows happens while it is held. */
const arrived = (fake: FakeConvex.FakeConvex, path: string) =>
  fake.requestsTo(path).pipe(
    Effect.repeat({
      schedule: Schedule.spaced("10 millis"),
      until: (requests) => requests.length > 0,
    }),
  );

/** Has the core sign in whoever asks, as the person their username names. */
const signInAnyone = (fake: FakeConvex.FakeConvex) =>
  fake.handle("auth:signIn", ({ args }) =>
    Effect.succeed(
      sessionOf(
        Predicate.hasProperty(args, "params") &&
          Predicate.hasProperty(args.params, "username") &&
          args.params.username === "bob"
          ? "bob"
          : "ada",
      ),
    ),
  );

const signIn = (platform: PlatformSdk, username: string) =>
  Effect.promise(() => platform.session.signInWithPassword({ username, password: "secret" }));

const rename = (platform: PlatformSdk) =>
  platform.core.accounts.me.setDisplayName({ displayName: "Ada" });

/** Waits until no change waits, as when the last one was dropped. */
const noneWaits = (platform: PlatformSdk) =>
  Effect.promise(() => vi.waitFor(() => expect(platform.changes.waitingSince()).toBeNull()));

/**
 * What stays unhandled among the rejections `body` leaves behind, in order. It listens in place of
 * the test runner, which fails a run on any.
 */
const unhandledIn = async (body: () => Promise<void>): Promise<ReadonlyArray<unknown>> => {
  const runners = process.listeners("unhandledRejection");
  const heard: unknown[] = [];

  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (reason) => heard.push(reason));

  try {
    await body();
    await vi.waitFor(() => expect(heard).not.toStrictEqual([]));
    // Node tells every rejection of one turn before the next one starts.
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.removeAllListeners("unhandledRejection");

    for (const runner of runners) process.on("unhandledRejection", runner);
  }

  return heard;
};

/** Resolves once `answer` does, whichever way. */
const settled = <A>(answer: Promise<A>): Promise<void> =>
  answer.then(
    () => undefined,
    () => undefined,
  );

describe("changes", () => {
  it("wait from the call until the server's answer, and tell each time the oldest differs", () =>
    withPlatform((platform, fake) =>
      Effect.gen(function* () {
        const name = yield* held(fake, "core/accounts/me:setDisplayName");
        const told: (number | null)[] = [];

        platform.changes.subscribe(() => told.push(platform.changes.waitingSince()));
        expect(platform.changes.waitingSince()).toBeNull();

        const before = Date.now();
        const change = platform.core.accounts.me.setDisplayName({ displayName: "Ada" });
        const since = platform.changes.waitingSince();

        expect(since).toBeGreaterThanOrEqual(before);
        yield* arrived(fake, "core/accounts/me:setDisplayName");
        expect(platform.changes.waitingSince()).toBe(since);

        yield* name.answer(DONE);
        yield* Effect.promise(() => change);
        expect(platform.changes.waitingSince()).toBeNull();
        expect(told).toStrictEqual([since, null]);
      }),
    ));

  it("stop waiting when the server refuses them or cannot be reached", () =>
    withPlatform((platform, fake) =>
      Effect.gen(function* () {
        for (const reply of [Reply.Failure({ code: "forbidden", message: "No" }), Reply.Drop()]) {
          yield* fake.reply("core/accounts/me:setDisplayName", reply);

          const change = platform.core.accounts.me.setDisplayName({ displayName: "Ada" });

          expect(platform.changes.waitingSince()).not.toBeNull();
          yield* Effect.promise(() => expect(change).rejects.toThrow());
          expect(platform.changes.waitingSince()).toBeNull();
        }
      }),
    ));

  it("since the oldest that waits: a newer one takes over only once the older is answered", async () => {
    let now = 1_000;
    const changes = waitingChanges(() => now);
    const told: (number | null)[] = [];

    const send = () => {
      const change = Promise.withResolvers<void>();
      const answer = changes.track(change.promise);

      return () => {
        change.resolve();

        return answer;
      };
    };

    changes.subscribe(() => told.push(changes.waitingSince()));

    const answerFirst = send();

    now = 1_400;
    const answerSecond = send();

    expect(changes.waitingSince()).toBe(1_000);
    await answerFirst();
    expect(changes.waitingSince()).toBe(1_400);

    now = 1_900;
    const answerThird = send();

    await answerThird();
    expect(changes.waitingSince()).toBe(1_400);
    await answerSecond();
    expect(told).toStrictEqual([1_000, 1_400, null]);
  });

  it("leave a failure nobody caught unhandled, once, and a caught one handled", () =>
    withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* fake.reply(
          "core/accounts/me:setDisplayName",
          Reply.Failure({ code: "forbidden", message: "No" }),
        );

        const heard = yield* Effect.promise(() =>
          unhandledIn(async () => {
            await rename(platform).catch(() => undefined);
            void rename(platform);
          }),
        );

        expect(heard).toStrictEqual([expect.objectContaining({ message: "No" })]);
      }),
    ));

  it("leave out reads and what an app sends on its own", () =>
    withPlatform((platform, fake) =>
      Effect.gen(function* () {
        const calls = {
          "core/server:info": () => settled(platform.core.server.info()),
          "core/server:time": () => settled(platform.core.server.time()),
          "core/together:heartbeat": () =>
            settled(platform.core.together.heartbeat({ domain: "music" })),
          "music/queue:jump": () => settled(platform.music.queue.jump({ itemId })),
        };

        for (const [path, call] of Object.entries(calls)) {
          const answer = yield* held(fake, path);
          const sent = call();

          yield* arrived(fake, path);
          expect([path, platform.changes.waitingSince()]).toStrictEqual([path, null]);
          yield* answer.answer(Reply.Crash({ message: "Held" }));
          yield* Effect.promise(() => sent);
        }
      }),
    ));

  it("are dropped by a sign-out, and by another person signing in", () =>
    withPlatform((platform, fake) =>
      Effect.gen(function* () {
        const name = yield* held(fake, "core/accounts/me:setDisplayName");

        yield* signInAnyone(fake);

        const revoke = yield* held(fake, "core/auth/sessions:revoke");

        yield* signIn(platform, "ada");
        const first = settled(rename(platform));

        expect(platform.changes.waitingSince()).not.toBeNull();
        yield* signIn(platform, "bob");
        yield* noneWaits(platform);

        const second = settled(rename(platform));

        expect(platform.changes.waitingSince()).not.toBeNull();
        const leaving = platform.session.signOut();

        // Before the server has ended the session, which it may never answer.
        yield* noneWaits(platform);
        yield* revoke.answer(DONE);
        yield* Effect.promise(() => leaving);

        // The dropped ones settle later, and end nothing that waits then.
        const third = settled(rename(platform));

        yield* name.answer(DONE);
        yield* Effect.promise(() => Promise.all([first, second, third]));
        expect(platform.changes.waitingSince()).toBeNull();
      }),
    ));

  it("are dropped with their session when they went to another server", () =>
    withPlatform((platform, fake) =>
      Effect.gen(function* () {
        yield* signInAnyone(fake);
        yield* signIn(platform, "ada");
        void platform.session.trackChange(new Promise(() => undefined));
        expect(platform.changes.waitingSince()).not.toBeNull();
        yield* signIn(platform, "bob");
        yield* noneWaits(platform);
      }),
    ));

  it("hold a media server command a person runs to change something, until its answer", () =>
    withPlatform((platform) =>
      Effect.gen(function* () {
        const holding = new Map<string, () => void>();

        const server = yield* Effect.acquireRelease(
          Effect.promise(async () => {
            const opened = createServer((request, response) => {
              holding.set(request.url ?? "", () => {
                response.writeHead(500, { "content-type": "application/json" }).end("{}");
              });
            });

            await new Promise<void>((resolve) => opened.listen(0, "127.0.0.1", resolve));

            return opened;
          }),
          (opened) => Effect.sync(() => opened.close()),
        );

        const address = server.address();

        if (address === null || Predicate.isString(address)) throw new Error("Not on TCP");

        const media = createMediaServer({
          url: `http://127.0.0.1:${String(address.port)}`,
          session: platform.session,
        });

        const reached = (path: string) =>
          Effect.promise(() => vi.waitFor(() => expect([...holding.keys()]).toContain(path)));

        const listed = media.run("libraries.folders", {}).catch(() => undefined);

        yield* reached("/api/libraries/folders");
        expect(platform.changes.waitingSince()).toBeNull();

        const previewed = media
          .run("radioDirectory.preview", { stationuuid: STATION })
          .catch(() => undefined);

        yield* reached("/api/radio/directory/preview");
        expect(platform.changes.waitingSince()).toBeNull();

        const restored = media
          .run("backups.restore", { backupId: BackupId.make("2026-12-27T00-00-00Z") })
          .catch(() => undefined);

        yield* reached("/api/backups/restore");
        expect(platform.changes.waitingSince()).not.toBeNull();

        for (const answer of holding.values()) answer();
        yield* Effect.promise(() => Promise.all([listed, previewed, restored]));
        expect(platform.changes.waitingSince()).toBeNull();
      }),
    ));
});
