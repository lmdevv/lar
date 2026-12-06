import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import type { Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";

import * as Platform from "../platform/platform";
import { createPlatform } from "../platform/promise";
import { createPlatformPerson, stackSignIn } from "../testing/platform-people";
import { ownClientFetch } from "../testing/own-client";
import type { PlatformPerson } from "../testing/platform-people";
import { findPlatformStack } from "../testing/stack-env";
import * as TokenStorage from "../token-storage";
import type { KeyValueStore } from "../token-storage";

const stack = findPlatformStack();

const url = stack?.url ?? "";

const stackOrEmpty = stack ?? { url, adminKey: "", signInUrl: "" };

/** The Promise entry's sign-in options: the stack's boundary, as a client of its own. */
const signInOptions = () => ({ signInUrl: stackOrEmpty.signInUrl, signInFetch: ownClientFetch() });

const KEY = "lar.session";

const RENEWAL_LEAD_MS = 30_000;

const decodeClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ exp: Schema.Finite })),
);

const expiresAt = (token: string): number =>
  decodeClaims(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()).exp * 1000;

const memoryStore = () => {
  const items = new Map<string, string>();

  const store: KeyValueStore = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      items.set(key, value);
    },
    removeItem: (key) => {
      items.delete(key);
    },
  };

  const stored = () =>
    Option.flatMap(Option.fromNullishOr(items.get(KEY)), TokenStorage.parseStoredSession);

  /** The stored refresh token, which Convex Auth replaces on every renewal. */
  const refreshToken = (): string | null =>
    Option.match(stored(), {
      onNone: () => null,
      onSome: (session) => Redacted.value(session.refreshToken),
    });

  const token = (): string =>
    Option.match(stored(), {
      onNone: () => "",
      onSome: (session) => Redacted.value(session.token),
    });

  return { store, refreshToken, token };
};

const open = (store: KeyValueStore = memoryStore().store) =>
  Effect.map(
    Layer.build(
      Platform.layer({
        url,
        connection: "http",
        storage: TokenStorage.layerKeyValue(store, KEY),
        signIn: stackSignIn(stackOrEmpty),
      }),
    ),
    (context) => Context.get(context, Platform.Platform),
  );

const signedInAs = (person: PlatformPerson) =>
  Effect.gen(function* () {
    const platform = yield* open();

    yield* platform.session.signIn(
      Platform.Credentials.Password({
        username: person.username,
        password: Redacted.make(person.password),
      }),
    );

    return platform;
  });

const scoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>): Promise<A> =>
  Effect.runPromise(Effect.scoped(effect));

describe.skipIf(stack === undefined)("the platform SDK on the stack", { timeout: 60_000 }, () => {
  it("signs in with a password, calls a scoped command, and signs out", async () => {
    const person = await createPlatformPerson(stackOrEmpty, "sdk");

    const answer = await scoped(
      Effect.gen(function* () {
        const platform = yield* signedInAs(person);
        const info = yield* platform.core.server.info();
        const me = yield* platform.core.auth.sessions.current();

        yield* platform.session.signOut;

        return {
          info,
          me: { username: me.username, kind: me.kind, scopes: me.scopes },
          status: yield* platform.session.currentStatus,
          afterSignOut: yield* Effect.flip(platform.core.auth.sessions.current()),
          infoAfterSignOut: yield* platform.core.server.info(),
        };
      }),
    );

    expect(answer).toMatchObject({
      info: { name: "Lar" },
      me: {
        username: person.username,
        kind: "password",
        scopes: [
          "account",
          "movies:read",
          "movies:play",
          "movies:edit",
          "music:read",
          "music:play",
          "music:edit",
        ],
      },
      status: "signedOut",
      afterSignOut: { _tag: "Unauthenticated" },
      infoAfterSignOut: { name: "Lar" },
    });
  });

  it("renews a token about to expire and keeps the same session", async () => {
    const person = await createPlatformPerson(stackOrEmpty, "sdk-refresh");

    const memory = memoryStore();

    const answer = await scoped(
      Effect.gen(function* () {
        const clock = yield* Layer.build(TestClock.layer());

        return yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.now());
          const platform = yield* open(memory.store);

          yield* platform.session.signIn(
            Platform.Credentials.Password({
              username: person.username,
              password: Redacted.make(person.password),
            }),
          );

          const before = yield* platform.core.auth.sessions.current();
          const signedIn = memory.refreshToken();

          yield* TestClock.setTime(expiresAt(memory.token()) - RENEWAL_LEAD_MS);

          const after = yield* platform.core.auth.sessions.current();

          return {
            renewed: memory.refreshToken() !== signedIn && memory.refreshToken() !== null,
            sameSession: after.sessionId === before.sessionId,
          };
        }).pipe(Effect.provideContext(clock));
      }),
    );

    expect(answer).toStrictEqual({ renewed: true, sameSession: true });
  });

  it("opens a person's tile on a shared device with their password", async () => {
    const admin = await createPlatformPerson(stackOrEmpty, "sdk-tv-admin", "admin");

    const person = await createPlatformPerson(stackOrEmpty, "sdk-tile");

    const answer = await scoped(
      Effect.gen(function* () {
        const host = yield* signedInAs(admin);
        const viewer = yield* signedInAs(person);
        const tv = yield* host.core.devices.registry.enroll({ name: "Living room TV" });
        const { userId } = yield* viewer.core.auth.sessions.current();

        yield* viewer.core.devices.tiles.setListed({ userId, listed: true });
        yield* host.core.devices.registry.setMode({ deviceId: tv.deviceId, mode: "shared" });

        const shared = yield* open();

        yield* shared.session.signIn(
          Platform.Credentials.Tile({
            device: Redacted.make(tv.device),
            userId,
            proof: Option.some(
              Platform.TileProof.Password({ by: userId, password: Redacted.make(person.password) }),
            ),
          }),
        );

        return yield* shared.core.auth.sessions.current();
      }),
    );

    expect(answer).toMatchObject({ username: person.username, kind: "tile" });
  });

  it("exchanges a phone's grant for each app's own session until the grant is revoked", async () => {
    const person = await createPlatformPerson(stackOrEmpty, "sdk-grant");

    const answer = await scoped(
      Effect.gen(function* () {
        const movies = yield* signedInAs(person);
        const { userId } = yield* movies.core.auth.sessions.current();
        const first = yield* movies.core.devices.registry.enroll({ name: "Movies on iPhone" });
        const issued = yield* movies.core.devices.deviceGrants.issue({ name: "iPhone" });

        const music = yield* open();

        yield* music.session.signIn(
          Platform.Credentials.Grant({ userId, grant: Redacted.make(issued.grant) }),
        );

        const second = yield* music.core.devices.registry.enroll({ name: "Music on iPhone" });
        const exchanged = yield* music.core.auth.sessions.current();

        yield* movies.core.devices.deviceGrants.revoke({ grantId: issued.grantId });

        return {
          userId,
          grant: issued.grant,
          devices: [first.deviceId, second.deviceId],
          exchanged,
          afterRevoke: yield* Effect.flip(music.core.auth.sessions.current()),
          issuerAfterRevoke: yield* Effect.flip(movies.core.auth.sessions.current()),
        };
      }),
    );

    expect(answer.exchanged).toMatchObject({ username: person.username, kind: "grant" });
    expect(answer.exchanged.device?.deviceId).toBe(answer.devices[1]);
    expect(new Set(answer.devices).size).toBe(2);
    expect(answer.afterRevoke).toMatchObject({ _tag: "Unauthenticated" });
    expect(answer.issuerAfterRevoke).toMatchObject({ _tag: "Unauthenticated" });

    const platform = createPlatform({ url, connection: "http", ...signInOptions() });

    try {
      await expect(
        platform.session.exchangeGrant({ userId: answer.userId, grant: answer.grant }),
      ).rejects.toMatchObject({ _tag: "Unauthenticated" });
      expect(await platform.session.status()).toBe("signedOut");
    } finally {
      await platform.dispose();
    }
  });
});
