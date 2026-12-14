/**
 * A core on `@lar-media/sdk`'s fake Convex deployment that knows API keys as the real one does, for
 * `/mcp`: it redeems a key into a session of its own after checking the boundary pass (keeping the
 * address digest and door the pass names), redeems a key at the guest door only while the key is
 * switched to the internet and the admin's setting is on, refuses a switch while the setting is
 * off and ends every switch when it goes off, notes each redemption as the key's last
 * use, keeps a key's newest 100 sessions, renews and ends sessions, ends a revoked key's sessions,
 * answers `core.auth.sessions.current` with the scopes the session holds on that call and whether
 * its key may be used from the internet then, and keeps each person's playlists. Its refusals are
 * the core's: one `unauthenticated` message for every key that does not work, a key refused at the
 * guest door included, `forbidden` for a pass it does not take, and `forbidden` for every call a
 * service principal's session makes.
 */
import { createHash } from "node:crypto";

import { matchesMcpResource } from "@lar-media/contracts/mcp-oauth";
import { canonicalAddress } from "@lar-media/contracts/rate-limit";
import { loadPassKeys, PASS_PARAM } from "@lar-media/contracts/sign-in";
import type { PassDoor, PassKeys, SignInJson } from "@lar-media/contracts/sign-in";
import type { FakeConvex } from "@lar-media/sdk/testing/fake-convex";
import { jwtExpiringAt, Reply } from "@lar-media/sdk/testing/fake-convex";
import { Effect, Option, Schema } from "effect";

/** The core's cap on one key's live sessions; a new one ends the oldest. */
export const KEY_SESSIONS_MAX = 100;

const BAD_KEY = "This API key does not work";

const BAD_PASS = "Sign in through the server: the core takes sign-ins only from its sign-in route";

const SERVICE = "A service principal runs only server functions";

interface Key {
  readonly userId: string;
  readonly scopes: ReadonlyArray<string>;
  /** A service principal's key, as the media service's own. */
  readonly service: boolean;
  /** Whether this key is an MCP OAuth access token bound to `door` and `resource`. */
  readonly oauth?:
    | {
        readonly door: PassDoor;
        readonly resource: string;
        expiresAt: number;
      }
    | undefined;
  working: boolean;
  /**
   * The setting's epoch when its owner switched it to the internet, or null while switched off. It
   * holds while the setting is on in that epoch.
   */
  internetEpoch: number | null;
  /** When a redemption last opened a session for it, in epoch milliseconds. */
  lastUsedAt: number | null;
}

/** One session a key opened. */
interface KeySession {
  readonly id: string;
  readonly key: string;
  readonly userId: string;
  /** The key's scopes, as the session was opened with them. */
  readonly scopes: ReadonlyArray<string>;
  readonly service: boolean;
  live: boolean;
}

interface Playlist {
  readonly id: string;
  readonly name: string;
}

const SignIn = Schema.Struct({
  provider: Schema.Literals(["apiKey", "mcpOAuth"]),
  params: Schema.Record(Schema.String, Schema.Json),
});

const Refresh = Schema.Struct({ refreshToken: Schema.String });

const KeyParams = Schema.Struct({ key: Schema.String });

const OAuthParams = Schema.Struct({ token: Schema.String, resource: Schema.String });

const Create = Schema.Struct({ name: Schema.String });

const Remove = Schema.Struct({ playlistId: Schema.String });

const decodeSignIn = Schema.decodeUnknownOption(SignIn);

const decodeRefresh = Schema.decodeUnknownOption(Refresh);

const decodeKeyParams = Schema.decodeUnknownOption(KeyParams);

const decodeOAuthParams = Schema.decodeUnknownOption(OAuthParams);

const decodeCreate = Schema.decodeUnknownSync(Create);

const decodeRemove = Schema.decodeUnknownSync(Remove);

/** The digest a pass names for `address`: SHA-256's first 16 bytes, unpadded base64url. */
export const addressDigestOf = (address: string): string =>
  createHash("sha256")
    .update(canonicalAddress(address))
    .digest()
    .subarray(0, 16)
    .toString("base64url");

const playlistRow = (playlist: Playlist, userId: string) => ({
  id: playlist.id,
  name: playlist.name,
  description: null,
  trackCount: 0,
  durationMs: 0,
  artUrls: [],
  updatedAt: 1_765_000_000_000,
  owner: { id: userId, name: userId },
  visibility: "private",
  sharedWithPeople: false,
  access: "owner",
});

/** The fake core's state and controls. */
export interface FakeKeyCore {
  /** Issues a key to `userId` holding `scopes`, for the household's door alone as the core does. */
  readonly issue: (userId: string, scopes: ReadonlyArray<string>) => string;
  /** Registers an opaque MCP OAuth access token bound to `door`, `resource`, and `expiresAt`. */
  readonly registerOAuthAccess: (options: {
    readonly token: string;
    readonly userId: string;
    readonly scopes: ReadonlyArray<string>;
    readonly door: PassDoor;
    readonly resource: string;
    readonly expiresAt: number;
  }) => void;
  /** Expires an OAuth access token immediately (and ends its warm sessions). */
  readonly expireOAuthAccess: (token: string) => void;
  /**
   * Switches `key` to the internet or off it, as `core.auth.apiKeys.setInternet` does: false when
   * it refuses to switch one on, while the admin's setting is off.
   */
  readonly setInternet: (key: string, internet: boolean) => boolean;
  /**
   * Turns the admin's setting on or off, as `core.server.agents.configure` does: off ends every
   * key's switch.
   */
  readonly allowAgents: (internet: boolean) => void;
  /** When a redemption last opened a session for `key`, or null when none has. */
  readonly lastUsedOf: (key: string) => number | null;
  /** The door of every pass a redemption carried. */
  readonly passDoors: () => ReadonlyArray<PassDoor>;
  /** Issues a key to the service principal `name`, as the core issues the media service's. */
  readonly issueService: (name: string) => string;
  /**
   * Limits `userId` to `scopes`, as a changed role does: each of their sessions holds only the
   * scopes in both, from the next call on.
   */
  readonly narrowAccess: (userId: string, scopes: ReadonlyArray<string>) => void;
  /** Revokes `key`, ending its sessions, as `core.auth.apiKeys.revoke` does. */
  readonly revoke: (key: string) => void;
  /** Opens a session for `key` as a client elsewhere would, as one a crashed server left. */
  readonly openElsewhere: (key: string) => void;
  /** Every session keys opened, oldest first. */
  readonly sessions: () => ReadonlyArray<KeySession>;
  /** The live sessions of `key`. */
  readonly liveSessionsOf: (key: string) => ReadonlyArray<KeySession>;
  /** The address digest of every pass a redemption carried. */
  readonly passAddresses: () => ReadonlyArray<string>;
  /** How many times a session's token was renewed. */
  readonly refreshes: () => number;
  /** Every token and refresh token handed out. */
  readonly secretsHandedOut: () => ReadonlyArray<string>;
  /** The names of `userId`'s playlists. */
  readonly playlistsOf: (userId: string) => ReadonlyArray<string>;
  /** How long each token lives; the SDK renews one within a minute of its end. */
  readonly setTokenLifetime: (millis: number) => void;
}

/** Installs the fake core's functions on `fake`, checking passes with ring `ring`. */
export const make = (fake: FakeConvex, ring: string): Effect.Effect<FakeKeyCore> =>
  Effect.gen(function* () {
    const loaded = yield* Effect.promise(() => loadPassKeys(ring));

    if (!loaded.ok) return yield* Effect.die(loaded.error);
    const passKeys: PassKeys = loaded.value;
    const keys = new Map<string, Key>();
    const sessions: Array<KeySession> = [];
    const tokens = new Map<string, { readonly session: KeySession; readonly expiresAt: number }>();
    const refreshTokens = new Map<string, KeySession>();
    const playlists = new Map<string, Array<Playlist>>();
    const addresses: Array<string> = [];
    const doors: Array<PassDoor> = [];
    let agents = false;
    let agentsEpoch = 0;

    /** Whether `key`'s switch holds now: set while the setting was on, in its epoch. */
    const switchHolds = (key: Key | undefined) =>
      agents && key !== undefined && key.internetEpoch === agentsEpoch;

    const access = new Map<string, ReadonlyArray<string>>();
    const handedOut: Array<string> = [];
    let counter = 0;
    let renewed = 0;
    let tokenLifetime = 10 * 60_000;

    const nextId = (prefix: string) => {
      counter += 1;

      return `${prefix}${String(counter)}`;
    };

    const tokensFor = (session: KeySession) => {
      const expiresAt = Date.now() + tokenLifetime;
      const token = jwtExpiringAt(expiresAt, `${session.userId}|${session.id}`);
      const refreshToken = nextId(`refresh-${session.id}-`);

      tokens.set(token, { session, expiresAt });
      refreshTokens.set(refreshToken, session);
      handedOut.push(token, refreshToken);

      return { token, refreshToken };
    };

    const open = (keyText: string, key: Key): KeySession => {
      const session: KeySession = {
        id: nextId("session-"),
        key: keyText,
        userId: key.userId,
        scopes: key.scopes,
        service: key.service,
        live: true,
      };

      sessions.push(session);
      const live = sessions.filter((each) => each.key === keyText && each.live);

      for (const oldest of live.slice(0, Math.max(0, live.length - KEY_SESSIONS_MAX))) {
        oldest.live = false;
      }

      return session;
    };

    /** The scopes `session` holds on this call, as the core's `heldScopes` works them out. */
    const heldScopes = (session: KeySession): ReadonlyArray<string> => {
      const allowed = access.get(session.userId);

      return allowed === undefined
        ? session.scopes
        : session.scopes.filter((scope) => allowed.includes(scope));
    };

    const redeem = (
      provider: "apiKey" | "mcpOAuth",
      params: Readonly<Record<string, Schema.Json>>,
    ) =>
      Effect.gen(function* () {
        const { [PASS_PARAM]: pass, ...rest } = params;

        if (pass === undefined) return Reply.Failure({ code: "forbidden", message: BAD_PASS });

        // SAFETY: Schema.Json values are JSON, which is what a sign-in's params are.
        const own = rest as SignInJson;

        const checked = yield* Effect.promise(() =>
          passKeys.verify(pass, provider, own, Date.now()),
        );

        if (!checked.ok) return Reply.Failure({ code: "forbidden", message: BAD_PASS });

        addresses.push(checked.value.addressDigest);
        doors.push(checked.value.door);

        if (provider === "mcpOAuth") {
          const parsed = decodeOAuthParams(rest);
          const key = Option.isSome(parsed) ? keys.get(parsed.value.token) : undefined;

          if (
            Option.isNone(parsed) ||
            key === undefined ||
            !key.working ||
            key.oauth === undefined ||
            key.oauth.expiresAt <= Date.now() ||
            key.oauth.door !== checked.value.door ||
            !matchesMcpResource(parsed.value.resource, key.oauth.resource)
          ) {
            return Reply.Failure({ code: "unauthenticated", message: BAD_KEY });
          }

          if (checked.value.door === "guest" && !switchHolds(key)) {
            return Reply.Failure({ code: "unauthenticated", message: BAD_KEY });
          }

          key.lastUsedAt = Date.now();

          return Reply.Success({
            value: { tokens: tokensFor(open(parsed.value.token, key)) },
          });
        }

        const keyText = decodeKeyParams(rest);
        const key = Option.isSome(keyText) ? keys.get(keyText.value.key) : undefined;

        if (
          Option.isNone(keyText) ||
          key === undefined ||
          !key.working ||
          key.oauth !== undefined
        ) {
          return Reply.Failure({ code: "unauthenticated", message: BAD_KEY });
        }

        if (checked.value.door === "guest" && !switchHolds(key)) {
          return Reply.Failure({ code: "unauthenticated", message: BAD_KEY });
        }

        key.lastUsedAt = Date.now();

        return Reply.Success({ value: { tokens: tokensFor(open(keyText.value.key, key)) } });
      });

    const signIn = (args: Schema.Json) =>
      Effect.suspend(() => {
        const refresh = decodeRefresh(args);

        if (Option.isSome(refresh)) {
          const session = refreshTokens.get(refresh.value.refreshToken);

          refreshTokens.delete(refresh.value.refreshToken);

          if (session === undefined || !session.live) {
            return Effect.succeed(Reply.Success({ value: { tokens: null } }));
          }

          renewed += 1;

          return Effect.succeed(Reply.Success({ value: { tokens: tokensFor(session) } }));
        }

        const signInArgs = decodeSignIn(args);

        return Option.isSome(signInArgs)
          ? redeem(signInArgs.value.provider, signInArgs.value.params)
          : Effect.succeed(Reply.Failure({ code: "invalid_args", message: "Unknown sign-in" }));
      });

    /** The live session a request's bearer token belongs to. */
    const sessionOf = (authorization: string | undefined): KeySession | undefined => {
      const held = tokens.get(authorization?.replace(/^Bearer /u, "") ?? "");

      return held !== undefined && held.session.live && held.expiresAt > Date.now()
        ? held.session
        : undefined;
    };

    const signedIn =
      (answer: (session: KeySession, args: Schema.Json) => Reply) =>
      (request: { readonly authorization: string | undefined; readonly args: Schema.Json }) =>
        Effect.sync(() => {
          const session = sessionOf(request.authorization);

          if (session === undefined) {
            return Reply.Failure({ code: "unauthenticated", message: "Sign in first" });
          }

          return session.service
            ? Reply.Failure({ code: "forbidden", message: SERVICE })
            : answer(session, request.args);
        });

    const listOf = (userId: string): Array<Playlist> => {
      const list = playlists.get(userId) ?? [];

      playlists.set(userId, list);

      return list;
    };

    yield* fake.handle("auth:signIn", (request) => signIn(request.args));

    yield* fake.handle("core/auth/sessions:revoke", (request) =>
      Effect.sync(() => {
        const refresh = decodeRefresh(request.args);

        const session = Option.isSome(refresh)
          ? refreshTokens.get(refresh.value.refreshToken)
          : undefined;

        if (session !== undefined) session.live = false;

        return Reply.Success({ value: null });
      }),
    );

    yield* fake.handle(
      "core/auth/sessions:current",
      signedIn((session) =>
        Reply.Success({
          value: {
            userId: session.userId,
            username: session.userId,
            displayName: null,
            role: "member",
            sessionId: session.id,
            kind: "apiKey",
            scopes: [...heldScopes(session)],
            device: null,
            internet: switchHolds(keys.get(session.key)),
          },
        }),
      ),
    );

    yield* fake.handle(
      "music/playlists:list",
      signedIn((session) =>
        Reply.Success({
          value: {
            page: listOf(session.userId).map((playlist) => playlistRow(playlist, session.userId)),
            continueCursor: "end",
            isDone: true,
          },
        }),
      ),
    );

    yield* fake.handle(
      "music/playlists:create",
      signedIn((session, args) => {
        const playlist = { id: nextId("playlist-"), name: decodeCreate(args).name };

        listOf(session.userId).push(playlist);

        return Reply.Success({ value: { playlistId: playlist.id, rest: [] } });
      }),
    );

    yield* fake.handle(
      "music/playlists:remove",
      signedIn((session, args) => {
        const list = listOf(session.userId);
        const index = list.findIndex((playlist) => playlist.id === decodeRemove(args).playlistId);

        if (index === -1) return Reply.Failure({ code: "not_found", message: "No such playlist" });
        list.splice(index, 1);

        return Reply.Success({ value: null });
      }),
    );

    return {
      issue: (userId, scopes) => {
        const key = `mk_${nextId("row")}.${crypto.randomUUID().replaceAll("-", "")}`;

        keys.set(key, {
          userId,
          scopes,
          service: false,
          working: true,
          internetEpoch: null,
          lastUsedAt: null,
        });

        return key;
      },
      registerOAuthAccess: ({ token, userId, scopes, door, resource, expiresAt }) => {
        keys.set(token, {
          userId,
          scopes,
          service: false,
          oauth: { door, resource, expiresAt },
          working: true,
          internetEpoch: null,
          lastUsedAt: null,
        });
      },
      expireOAuthAccess: (token) => {
        const key = keys.get(token);

        if (key?.oauth !== undefined) key.oauth.expiresAt = Date.now() - 1;

        for (const session of sessions) {
          if (session.key === token) session.live = false;
        }
      },
      issueService: (name) => {
        const key = `mk_${nextId("row")}.${crypto.randomUUID().replaceAll("-", "")}`;

        keys.set(key, {
          userId: name,
          scopes: [],
          service: true,
          working: true,
          internetEpoch: null,
          lastUsedAt: null,
        });

        return key;
      },
      setInternet: (keyText, internet) => {
        const key = keys.get(keyText);

        if (key === undefined || (internet && !agents)) return false;
        key.internetEpoch = internet ? agentsEpoch : null;

        return true;
      },
      allowAgents: (internet) => {
        if (agents && !internet) agentsEpoch += 1;
        agents = internet;
      },
      lastUsedOf: (keyText) => keys.get(keyText)?.lastUsedAt ?? null,
      passDoors: () => doors,
      narrowAccess: (userId, scopes) => {
        access.set(userId, scopes);
      },
      revoke: (keyText) => {
        const key = keys.get(keyText);

        if (key !== undefined) key.working = false;

        for (const session of sessions) {
          if (session.key === keyText) session.live = false;
        }
      },
      openElsewhere: (keyText) => {
        const key = keys.get(keyText);

        if (key !== undefined) open(keyText, key);
      },
      sessions: () => sessions,
      liveSessionsOf: (keyText) => sessions.filter((each) => each.key === keyText && each.live),
      passAddresses: () => addresses,
      refreshes: () => renewed,
      secretsHandedOut: () => handedOut,
      playlistsOf: (userId) => (playlists.get(userId) ?? []).map((playlist) => playlist.name),
      setTokenLifetime: (millis) => {
        tokenLifetime = millis;
      },
    };
  });
