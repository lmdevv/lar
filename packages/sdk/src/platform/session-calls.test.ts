/**
 * Calls stay with the session they were made in, through the client the apps open: its real Convex
 * connection against the fake deployment, whose line a test cuts and restores.
 */
import { Unauthenticated } from "@lar-media/contracts/errors";
import { Brand, Deferred, Effect, Exit, Option, Redacted, Schema, Scope } from "effect";
import { describe, expect, it, vi } from "vitest";

import type { SharedStore, SharedTransaction } from "../shared-store";

import * as FakeConvex from "../testing/fake-convex";
import { jwtExpiringAt, Reply } from "../testing/fake-convex";
import { TransportError } from "../sdk-errors";
import { keepSession, subjectOf } from "../token-storage";

import { createPlatform } from "./promise";
import type { PlatformOptions, PlatformSdk } from "./promise";

const HOUR = 3_600_000;

const LIKE = "music/likes:set";

const PASSWORD = "core/accounts/me:changePassword";

const SERVER = "core/server:info";

const SESSIONS = { ada: "ada|session-1", bo: "bo|session-2" } as const;

const ada = jwtExpiringAt(Date.now() + HOUR, SESSIONS.ada);

const bo = jwtExpiringAt(Date.now() + HOUR, SESSIONS.bo);

const tokens = (token: string, refreshToken: string) =>
  Reply.Success({ value: { tokens: { token, refreshToken } } });

/**
 * What `auth:signIn` answers a username or a refresh token, which starts with the username: a new
 * token of that person's session each time, as the client asks for one right after it signed in.
 */
const signInAnswer = (key: string, answered: number): Reply => {
  const person = key.split("-")[0];

  if (person !== "ada" && person !== "bo") return Reply.Success({ value: { tokens: null } });

  return tokens(
    jwtExpiringAt(Date.now() + HOUR + answered * 1000, SESSIONS[person]),
    `${person}-${String(answered)}`,
  );
};

const decodeSignIn = Schema.decodeUnknownEffect(
  Schema.Union([
    Schema.Struct({ refreshToken: Schema.String }),
    Schema.Struct({ params: Schema.Struct({ username: Schema.String }) }),
  ]),
);

/** Who a request with this header runs as. */
const personOf = (authorization: string | undefined): string => {
  if (authorization === undefined) return "nobody";

  const subject = subjectOf(Redacted.make(authorization.replace("Bearer ", "")));

  return Option.getOrElse(subject, () => "unknown").replace(/\|.*/u, "");
};

interface Opened {
  readonly fake: FakeConvex.FakeConvex;
  readonly platform: PlatformSdk;
  /** The people the calls to `path` ran as, in order. */
  readonly ranAs: (path: string) => ReadonlyArray<string>;
  /** Cuts the line, and resolves once the client noticed. */
  readonly cut: () => Promise<void>;
  readonly restore: () => void;
}

const withPlatform = async <A>(
  body: (opened: Opened) => Promise<A>,
  options: Pick<PlatformOptions, "storage" | "connection"> = {},
): Promise<A> => {
  const scope = Scope.makeUnsafe();
  const fake = await Effect.runPromise(Scope.provide(FakeConvex.make, scope));

  let answered = 0;

  Effect.runSync(
    fake.handle("auth:signIn", ({ args }) =>
      Effect.gen(function* () {
        const request = yield* Effect.orDie(decodeSignIn(args));

        answered += 1;

        return signInAnswer(
          "refreshToken" in request ? request.refreshToken : request.params.username,
          answered,
        );
      }),
    ),
  );

  for (const path of ["core/auth/sessions:revoke", LIKE, PASSWORD]) {
    Effect.runSync(fake.reply(path, Reply.Success({ value: null })));
  }

  // A public read that says who asked.
  Effect.runSync(
    fake.handle(SERVER, ({ authorization }) =>
      Effect.succeed(
        Reply.Success({
          value: { name: personOf(authorization), version: "0.2.0", hasOwner: true },
        }),
      ),
    ),
  );

  const platform = createPlatform({ url: fake.url, signInUrl: fake.signInUrl, ...options });

  try {
    return await body({
      fake,
      platform,
      ranAs: (path) =>
        Effect.runSync(fake.requestsTo(path)).map((request) => personOf(request.authorization)),
      cut: () =>
        new Promise((resolve) => {
          const stop = platform.onConnection(({ connected }) => {
            if (connected) return;
            resolve();
            void Promise.resolve().then(() => stop());
          });

          Effect.runSync(fake.cutSync);
        }),
      restore: () => Effect.runSync(fake.restoreSync),
    });
  } finally {
    await platform.dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
};

const signIn = (platform: PlatformSdk, username: string): Promise<void> =>
  platform.session.signInWithPassword({ username, password: "secret" });

const song = Brand.nominal<Parameters<PlatformSdk["music"]["likes"]["set"]>[0]["trackId"]>();

const like = async (platform: PlatformSdk): Promise<void> => {
  await platform.music.likes.set({ trackId: song("song-1"), liked: true });
};

const changePassword = async (platform: PlatformSdk): Promise<void> => {
  await platform.core.accounts.me.changePassword({
    currentPassword: "current-password",
    newPassword: "another-password",
  });
};

/** How a call ends whose session ended first. */
const UNKNOWN = "TransportError: may or may not have run";

/** How a call ends whose session ended before it was sent. */
const UNSENT = "TransportError: has not run";

/** How `call` ended: `answered`, or what it failed with, in short. */
const ending = (call: Promise<void>): Promise<string> =>
  call.then(
    () => "answered",
    (cause: unknown) => {
      if (!(cause instanceof TransportError)) return String(cause);

      if (cause.message.includes("may or may not have run")) return UNKNOWN;

      return cause.message.endsWith("has not run") ? UNSENT : String(cause);
    },
  );

const refused = (): Promise<never> => Promise.reject(new Unauthenticated({ message: "Refused" }));

/** A store the tabs of one browser share, which runs one transaction at a time. */
const memoryShared = (): SharedStore => {
  const items = new Map<string, string>();
  const listeners = new Set<() => void>();
  let last: Promise<unknown> = Promise.resolve();

  const tx: SharedTransaction = {
    get: (key) => Promise.resolve(items.get(key)),
    set: (key, value) => {
      items.set(key, value);

      return Promise.resolve();
    },
    remove: (key) => {
      items.delete(key);

      return Promise.resolve();
    },
    keys: () => Promise.resolve([...items.keys()]),
  };

  const alone = <A>(run: (tx: SharedTransaction) => Promise<A>): Promise<A> => {
    const ran = last.then(() => run(tx));

    last = ran.catch(() => undefined);

    return ran;
  };

  return {
    read: alone,
    write: async (run) => {
      const result = await alone(run);

      for (const listener of listeners) listener();

      return result;
    },
    subscribe: (onChange) => {
      listeners.add(onChange);

      return () => {
        listeners.delete(onChange);
      };
    },
  };
};

/** Keeps the session of `token` as another tab of the browser does, its `sequence`th sign-in. */
const otherTabSignsIn = (store: SharedStore, token: string, sequence: number): Promise<boolean> =>
  keepSession(
    store,
    { token: Redacted.make(token), refreshToken: Redacted.make(`refresh-${String(sequence)}`) },
    { deviceId: "device-1", code: "dv_1", sequence, basedOn: null },
  );

describe("a change no answer came for", () => {
  it.each([
    ["mutation", LIKE, like],
    ["action", PASSWORD, changePassword],
  ])(
    "fails when its person signs out, and never runs as the next person: %s",
    async (_, path, change) => {
      const outcome = await withPlatform(async ({ platform, ranAs, cut, restore }) => {
        await signIn(platform, "ada");
        await cut();
        const changed = ending(change(platform));

        await platform.session.signOut();
        const signingIn = signIn(platform, "bo");

        restore();
        await signingIn;
        await change(platform);

        return { changed: await changed, ranAs: ranAs(path) };
      });

      expect(outcome).toStrictEqual({
        changed: UNKNOWN,
        ranAs: ["bo"],
      });
    },
    20_000,
  );

  it("fails when another tab signs the next person in, and never runs as them", async () => {
    const store = memoryShared();

    await otherTabSignsIn(store, ada, 1);

    const outcome = await withPlatform(
      async ({ platform, ranAs, cut, restore }) => {
        await platform.core.server.info();
        await cut();
        const changed = ending(like(platform));

        await otherTabSignsIn(store, bo, 2);

        const failure = await changed;

        restore();
        await like(platform);

        return { failure, ranAs: ranAs(LIKE) };
      },
      { storage: store },
    );

    expect(outcome).toStrictEqual({
      failure: UNKNOWN,
      ranAs: ["bo"],
    });
  }, 20_000);

  it("fails when its session ends while the server still works on it", async () => {
    const outcome = await withPlatform(async ({ fake, platform }) => {
      const arrived = Deferred.makeUnsafe<void>();

      Effect.runSync(
        fake.handle(LIKE, () =>
          Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      await signIn(platform, "ada");
      const changed = ending(like(platform));

      await Effect.runPromise(Deferred.await(arrived));
      await platform.session.signOut();

      return changed;
    });

    expect(outcome).toBe(UNKNOWN);
  });

  it("goes out once when the line is back in the same session, renewed meanwhile", async () => {
    const outcome = await withPlatform(async ({ platform, ranAs, cut, restore }) => {
      await signIn(platform, "ada");
      await cut();
      const changed = ending(like(platform));
      const before = await platform.session.accessToken();

      // Two requests carry the first token. The refusal of one renews the session; the other's, heard
      // after that, has the connection take the renewed token.
      const carried = Deferred.makeUnsafe<void>();
      const heard = Deferred.makeUnsafe<void>();

      const late = ending(
        platform.session.refreshOnRefusal(async () => {
          Effect.runSync(Deferred.succeed(carried, undefined));
          await Effect.runPromise(Deferred.await(heard));

          return refused();
        }),
      );

      await Effect.runPromise(Deferred.await(carried));
      await ending(platform.session.refreshOnRefusal(refused));
      Effect.runSync(Deferred.succeed(heard, undefined));
      await late;
      const renewed = await platform.session.accessToken();

      restore();

      return { changed: await changed, renewed: renewed !== before, ranAs: ranAs(LIKE) };
    });

    expect(outcome).toStrictEqual({ changed: "answered", renewed: true, ranAs: ["ada"] });
  }, 20_000);
});

describe("the connection after a session with unanswered changes ended", () => {
  it("answers live queries and listeners as the next person, on one connection", async () => {
    const outcome = await withPlatform(async ({ fake, platform, cut, restore }) => {
      await signIn(platform, "ada");
      const info = platform.core.server.info.watch({});
      const names: Array<string> = [];
      const connected: Array<boolean> = [];

      const stopInfo = info.subscribe(() => {
        const state = info.getSnapshot();

        if (state.status === "success" && names.at(-1) !== state.data.name) {
          names.push(state.data.name);
        }
      });

      const stopConnection = platform.onConnection((state) => connected.push(state.connected));

      await vi.waitFor(() => expect(names).toStrictEqual(["ada"]), { timeout: 10_000 });
      await cut();
      const changed = ending(like(platform));

      await platform.session.signOut();
      restore();
      await signIn(platform, "bo");
      await changed;
      await vi.waitFor(() => expect(names.at(-1)).toBe("bo"), { timeout: 10_000 });
      await vi.waitFor(() => expect(connected.at(-1)).toBe(true), { timeout: 10_000 });
      stopInfo();
      await stopConnection();

      return { names, open: Effect.runSync(fake.syncConnections) };
    });

    expect(outcome.names.filter((name) => name !== "nobody")).toStrictEqual(["ada", "bo"]);
    expect(outcome.open).toBe(1);
  }, 30_000);
});

describe("a change over HTTP", () => {
  it("fails when its session ended while an earlier one held it up", async () => {
    const outcome = await withPlatform(
      async ({ fake, platform, ranAs }) => {
        const arrived = Deferred.makeUnsafe<void>();
        const release = Deferred.makeUnsafe<void>();

        Effect.runSync(
          fake.handle(LIKE, () =>
            Deferred.succeed(arrived, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(Reply.Success({ value: null })),
            ),
          ),
        );
        await signIn(platform, "ada");
        const first = ending(like(platform));
        const second = ending(like(platform));

        await Effect.runPromise(Deferred.await(arrived));
        await platform.session.signOut();
        await signIn(platform, "bo");
        Effect.runSync(Deferred.succeed(release, undefined));

        return { first: await first, second: await second, ranAs: ranAs(LIKE) };
      },
      { connection: "http" },
    );

    expect(outcome).toStrictEqual({
      first: "answered",
      second: UNSENT,
      ranAs: ["ada"],
    });
  });
});
