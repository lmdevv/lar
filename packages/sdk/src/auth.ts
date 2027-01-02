/**
 * Signing in and keeping the session's token fresh. Convex Auth issues a JWT that lasts an hour
 * and a refresh token that renews it. The engine signs in with whatever provider its caller names,
 * stores the tokens through `TokenStorage`, hands the Convex connection a token source that
 * refreshes on demand, and signs out on the server and locally.
 *
 * Sign-in and refresh go through a private fetch-based client rather than the shared connection:
 * the WebSocket client waits for its token before running calls, so refreshing through it would
 * wait on itself.
 */
import type { FunctionPath } from "@lar-media/contracts/command";
import { Unauthenticated } from "@lar-media/contracts/errors";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Value } from "convex/values";
import {
  Clock,
  Data,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberHandle,
  FiberMap,
  Option,
  Predicate,
  Redacted,
  Ref,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";

import * as ConvexTransport from "./convex-transport";
import * as MediaHttp from "./media-http";
import type { CallError } from "./sdk-errors";
import { ProtocolError, TransportError } from "./sdk-errors";
import * as TokenStorage from "./token-storage";
import type { StoredSession } from "./token-storage";

/** Whether the client holds a session. `loading` lasts until stored tokens have been read. */
export type AuthStatus = "loading" | "signedOut" | "signedIn";

/** A Convex Auth sign-in: a provider of the deployment and the params it takes. */
export interface SignInRequest {
  readonly provider: string;
  readonly params: Readonly<Record<string, Value>>;
}

/** Where a sign-in goes. Refreshes and sign-outs always go to the deployment itself. */
export type SignInRoute = Data.TaggedEnum<{
  /**
   * To the deployment's `auth:signIn`, with the params `prepare` answers, as the media server
   * signs itself in to the core with a pass of its own.
   */
  Direct: { readonly prepare: (request: SignInRequest) => Effect.Effect<SignInRequest> };
  /**
   * Through the media server's sign-in boundary at `url` (`@lar-media/contracts/sign-in`), which
   * limits sign-ins per client address and relays them to the core. The core takes no other.
   */
  Boundary: {
    readonly url: string;
    /**
     * The `fetch` the sign-in goes through; the global one when absent. A test that signs many
     * people in from one host passes one that names each as its own client, as a proxy in front
     * of the server does with `X-Forwarded-For`.
     */
    readonly fetch?: typeof fetch;
  };
}>;

/** Constructors for `SignInRoute`. */
export const SignInRoute = Data.taggedEnum<SignInRoute>();

const straight = SignInRoute.Direct({ prepare: Effect.succeed });

/**
 * The provider has not signed anyone in yet: the core's device code provider answers `pending`
 * until the code is approved and `denied` once it is refused.
 */
export class SignInWaiting extends Schema.TaggedError<
  SignInWaiting,
  { readonly brand: unique symbol }
>()("SignInWaiting", {
  state: Schema.Literals(["pending", "denied"]),
  message: Schema.String,
}) {}

const WaitingFailure = Schema.Struct({
  code: Schema.Literals(["pending", "denied"]),
  message: Schema.String,
});

const decodeWaiting = Schema.decodeUnknownOption(WaitingFailure);

const decodeJson = Schema.decodeUnknownEffect(Schema.Json);

/** Signs out and supplies the session's current token. */
export interface Interface {
  /** The current status, then every change. */
  readonly status: Stream.Stream<AuthStatus>;
  /** The status now, without waiting for a change. */
  readonly currentStatus: Effect.Effect<AuthStatus>;
  /**
   * Whether the connection runs signed out for now, because the server has failed to renew the
   * session for a while: now, then every change. The session stays signed in and stored, and is
   * renewed in the background; once a renewal succeeds the connection signs in again and this
   * turns false. False while signed out.
   */
  readonly reconnecting: Stream.Stream<boolean>;
  /** Whether the connection runs signed out for now, without waiting for a change. */
  readonly isReconnecting: Effect.Effect<boolean>;
  /**
   * Who is signed in now, as the account and session: renewing the session keeps it, signing in
   * as another account or session changes it. None while signed out.
   */
  readonly currentIdentity: Effect.Effect<Option.Option<string>>;
  /** Who is signed in, as `currentIdentity` names them: now, then every change. */
  readonly identity: Stream.Stream<Option.Option<string>>;
  /** Ends the session on the server when reachable, then forgets it locally. */
  readonly signOut: Effect.Effect<void, TokenStorage.TokenStorageError>;
  /**
   * The token for the next request, refreshed when it is about to expire or when `forceRefresh`
   * says the server rejected it. None when signed out, when the refresh token was refused, or
   * when this refresh finds the server has failed to renew the session for a while.
   */
  readonly accessToken: (
    forceRefresh: boolean,
  ) => Effect.Effect<Option.Option<Redacted.Redacted>, TokenStorage.TokenStorageError>;
}

const Tokens = Schema.Struct({ token: Schema.String, refreshToken: Schema.String });

/** `auth:signIn` answers with tokens, null tokens when it signed nobody in, or a redirect. */
const SignInResult = Schema.Struct({ tokens: Schema.optionalKey(Schema.NullOr(Tokens)) });

/**
 * A refresh answers with tokens, or null tokens when the server no longer knows the session.
 * Anything else, a redirect included, is a server fault rather than a refusal.
 */
const RefreshResult = Schema.Struct({ tokens: Schema.NullOr(Tokens) });

const ExpiryClaims = Schema.Struct({ exp: Schema.Finite });

const decodeExpiry = Schema.decodeUnknownOption(Schema.fromJsonString(ExpiryClaims));

const EXPIRY_MARGIN_MS = 60_000;

const tokenExpiry = (token: string): Option.Option<number> =>
  Option.map(
    Option.flatMap(TokenStorage.tokenPayload(token), decodeExpiry),
    (claims) => claims.exp * 1000,
  );

const { sessionOf } = TokenStorage;

const isSameSession = (a: StoredSession, b: StoredSession): boolean => {
  const held = sessionOf(a);

  return Option.isSome(held) && Option.contains(sessionOf(b), held.value);
};

const isExpiring = (token: string, now: number): boolean =>
  Option.match(tokenExpiry(token), {
    onNone: () => false,
    onSome: (expiresAt) => expiresAt - EXPIRY_MARGIN_MS <= now,
  });

const toSession = (tokens: typeof Tokens.Type): StoredSession => ({
  token: Redacted.make(tokens.token),
  refreshToken: Redacted.make(tokens.refreshToken),
});

const SIGN_IN: FunctionPath = "auth:signIn";

const SIGN_OUT: FunctionPath = "auth:signOut";

/** Options for the session engine. */
export interface Options {
  /** The Convex deployment URL, the same one the connection uses. */
  readonly convexUrl: string;
  /**
   * How long the server may keep failing to renew a session, every refresh in between failing,
   * before the connection runs signed out while Auth keeps renewing; one minute when absent.
   */
  readonly refreshFailureLimit?: Duration.Duration;
  /**
   * The deployment's mutation that ends a session from any of its refresh tokens, as the core's
   * `core.auth.sessions.revoke` does. Without it, a sign-out calls `auth:signOut` with the
   * session's token.
   */
  readonly revoke?: FunctionPath;
  /** Where sign-ins go; straight to the deployment when absent. */
  readonly signIn?: SignInRoute;
}

type RefreshOutcome = Data.TaggedEnum<{
  Renewed: { readonly session: StoredSession };
  Refused: {};
  Kept: {};
  /** The server has failed every refresh for a while; its refresh token may still be good. */
  Stalled: {};
}>;

const RefreshOutcome = Data.taggedEnum<RefreshOutcome>();

const refused = (): Effect.Effect<RefreshOutcome> => Effect.succeed(RefreshOutcome.Refused());

const kept = (): Effect.Effect<RefreshOutcome> => Effect.succeed(RefreshOutcome.Kept());

const REFRESH_TIMEOUT = Duration.seconds(30);

/**
 * A connection waiting to reauthenticate stops, public queries included, until it gets a new
 * token or none, so a refresh the server keeps failing must hand it none for a while. A minute
 * outlasts a deploy or a burst of server errors.
 */
const DEFAULT_REFRESH_FAILURE_LIMIT = Duration.minutes(1);

const REFRESH_FAILURES_BEFORE_RECONNECTING = 3;

/**
 * Well past the longest the token fetcher waits between refreshes (30 seconds) plus a refresh's
 * own timeout. A longer gap between failures means nothing was retrying, as when the device
 * slept, so it starts a new run of failures rather than counting as time spent failing.
 */
const RETRY_GAP_LIMIT = Duration.minutes(2);

const renewalSchedule = Schedule.min([
  Schedule.exponential(Duration.seconds(1)),
  Schedule.spaced(Duration.seconds(30)),
]);

const SERVER_SIGN_OUT_TIMEOUT = Duration.seconds(10);

/**
 * How long a sign-in waits for the connection to run as the new session. A server that has not
 * answered by then is unreachable: the sign-in fails with `TransportError` and leaves no session.
 */
const AUTHENTICATION_WAIT = Duration.seconds(10);

/** A sign-out refused with one of these found nothing to end: the server no longer knows it. */
const SESSION_GONE = ["Unauthenticated", "Forbidden", "Expired"] as const;

const logStorageFailure = (error: TokenStorage.TokenStorageError): Effect.Effect<void> =>
  Effect.logWarning("Auth.tokenStorageFailed").pipe(
    Effect.annotateLogs({ operation: error.operation, message: error.message }),
  );

/**
 * The session lifecycle of any Convex Auth v1 deployment, with the provider left open: refresh,
 * stalls, and sign-out.
 */
export interface Engine extends Interface {
  /**
   * Signs in with `request` and stores the session. A provider that refuses fails with its
   * refusal, such as `Unauthenticated`; one that has not decided yet fails with `SignInWaiting`.
   */
  readonly open: (
    request: SignInRequest,
  ) => Effect.Effect<void, CallError | SignInWaiting | TokenStorage.TokenStorageError>;
  /** The held session's token as a request would carry it now, without renewing it. */
  readonly held: Effect.Effect<Option.Option<ConvexTransport.IssuedToken>>;
  /**
   * The session's token for a request to another server, renewed first when it is about to
   * expire, as `accessToken(false)` gives it, stamped for `refuse`.
   */
  readonly issue: Effect.Effect<
    Option.Option<ConvexTransport.IssuedToken>,
    TokenStorage.TokenStorageError
  >;
  /**
   * Applies the one refusal rule (D51) to a server's refusal of a request sent with `refused`,
   * fenced on that token: a refusal refreshes the session once only while the session and its
   * generation are still the ones the request went out with, and refusals of one generation share
   * that refresh. It never refreshes or ends a session the request did not go out with.
   */
  readonly refuse: (
    refused: Option.Option<ConvexTransport.IssuedToken>,
  ) => Effect.Effect<Refusal, TokenStorage.TokenStorageError>;
  /**
   * Has the connection take the held session's token now, after a refusal showed it still sends
   * an older one, as a WebSocket client does until its own scheduled renewal.
   */
  readonly catchUp: Effect.Effect<void>;
}

/**
 * What a refusal meant for the session, as `Engine.refuse` found it. None of them sends the
 * request again (D51):
 * - `renewed`: the session was renewed since the request went out, so nothing refreshes; the next
 *   request goes out with the renewed token;
 * - `stands`: the session is held still, after the one refresh this refusal or a concurrent one
 *   ran, so the refusal is the request's own;
 * - `ended`: no session is held now;
 * - `elsewhere`: the request went out signed out or as another session, which it never touches.
 */
export type Refusal = "renewed" | "stands" | "ended" | "elsewhere";

interface RefusalAnswer {
  readonly refusal: Refusal;
  readonly refreshed: Option.Option<Option.Option<Redacted.Redacted>>;
}

interface RefusalRefresh {
  readonly generation: number;
  readonly done: Deferred.Deferred<
    Option.Option<Redacted.Redacted>,
    TokenStorage.TokenStorageError
  >;
}

interface Epoch {
  readonly held: Option.Option<StoredSession>;
  readonly generation: number;
  readonly heldSince: number;
}

/**
 * Builds the session engine: reads the stored session, then gives the Convex connection a token
 * source. Requires the connection and a token store.
 */
export const makeEngine = Effect.fn("Auth.makeEngine")(function* (options: Options) {
  const transport = yield* ConvexTransport.ConvexTransport;
  const storage = yield* TokenStorage.TokenStorage;
  const context = yield* Effect.context();
  const scope = yield* Effect.scope;
  const gateway = new ConvexHttpClient(options.convexUrl, { logger: false });
  const status = yield* SubscriptionRef.make<AuthStatus>("loading");

  /**
   * The session held now and its generation, in one ref so a token is stamped with the generation
   * it was held at. The generation moves on whenever the held session changes, renewed or replaced,
   * and when a refusal's refresh finishes without changing it; `heldSince` is the generation the
   * held session took over at.
   */
  const epoch = yield* Ref.make<Epoch>({ held: Option.none(), generation: 0, heldSince: 0 });

  const heldSession = Effect.map(Ref.get(epoch), (now) => now.held);

  const identity = yield* SubscriptionRef.make(Option.none<string>());

  const setSession = (next: Option.Option<StoredSession>): Effect.Effect<void> =>
    Ref.update(epoch, (now) =>
      TokenStorage.sameStored(now.held, next)
        ? { ...now, held: next }
        : { held: next, generation: now.generation + 1, heldSince: now.generation + 1 },
    ).pipe(Effect.andThen(SubscriptionRef.set(identity, Option.flatMap(next, sessionOf))));

  /**
   * What this client last read from or wrote to the store. The store differs from it only after
   * another writer, such as another tab, and differs from `session` after a write here failed.
   */
  const lastStored = yield* Ref.make(Option.none<StoredSession>());
  const refreshing = yield* Semaphore.make(1);

  /**
   * The refresh a refusal of the current generation runs, which every refusal of that generation
   * awaits. Nothing else waits on it, so a refusal of anything older or of another person answers
   * at once.
   */
  const inflight = yield* Ref.make(Option.none<RefusalRefresh>());

  const lastAttempt = yield* Ref.make<{
    readonly finished: number;
    readonly session: Option.Option<StoredSession>;
    readonly forced: boolean;
  }>({ finished: 0, session: Option.none(), forced: false });

  const committing = yield* Semaphore.make(1);

  const refreshFailureLimit = options.refreshFailureLimit ?? DEFAULT_REFRESH_FAILURE_LIMIT;

  const failing = yield* Ref.make(
    Option.none<{
      readonly session: StoredSession;
      readonly failures: number;
      readonly failingMillis: number;
      readonly lastNanos: bigint;
    }>(),
  );

  const reconnecting = yield* SubscriptionRef.make(false);
  const renewal = yield* FiberHandle.make<void>();
  const ending = yield* FiberMap.make<string>();

  const callGateway = Effect.fn("Auth.callGateway")(function* (
    path: FunctionPath,
    args: Readonly<Record<string, Value>>,
    token: Option.Option<Redacted.Redacted>,
    kind: "action" | "mutation" = "action",
  ) {
    return yield* Effect.tryPromise({
      try: () => {
        if (Option.isSome(token)) gateway.setAuth(Redacted.value(token.value));
        else gateway.clearAuth();

        return kind === "action"
          ? gateway.action(makeFunctionReference<"action", typeof args, Schema.Json>(path), args)
          : gateway.mutation(
              makeFunctionReference<"mutation", typeof args, Schema.Json>(path),
              args,
            );
      },
      catch: (cause) =>
        Option.match(cause instanceof ConvexError ? decodeWaiting(cause.data) : Option.none(), {
          onNone: () => ConvexTransport.translateFailure(path, cause),
          onSome: ({ code, message }) => new SignInWaiting({ state: code, message }),
        }),
    });
  });

  const decodeTokens = Effect.fn("Auth.decodeTokens")(function* (
    raw: Schema.Json,
    answer: typeof SignInResult | typeof RefreshResult,
  ) {
    const result = yield* Schema.decodeUnknownEffect(answer)(raw).pipe(
      Effect.mapError(
        (cause) =>
          new ProtocolError({
            operation: SIGN_IN,
            message: "Protocol error in auth:signIn: unexpected sign-in response",
            cause,
          }),
      ),
    );

    return Option.map(Option.fromNullishOr(result.tokens), toSession);
  });

  const requestTokens = (
    args: Readonly<Record<string, Value>>,
    answer: typeof SignInResult | typeof RefreshResult,
  ) =>
    callGateway(SIGN_IN, args, Option.none()).pipe(
      Effect.flatMap((raw) => decodeTokens(raw, answer)),
    );

  const currentToken = Effect.map(
    heldSession,
    Option.map((current) => current.token),
  );

  const orTokenInMemory = (
    token: Effect.Effect<Option.Option<Redacted.Redacted>, TokenStorage.TokenStorageError>,
  ): Effect.Effect<Option.Option<Redacted.Redacted>> =>
    token.pipe(
      Effect.catchTag("TokenStorageError", (error) =>
        logStorageFailure(error).pipe(Effect.andThen(currentToken), Effect.flatMap(unlessRevoked)),
      ),
    );

  const tokenSource: ConvexTransport.AuthTokenSource = (rejected) =>
    Effect.runPromiseWith(context)(
      Option.match(rejected, {
        onNone: () => accessToken(false),
        onSome: (token) =>
          Effect.flatMap(refuseHeld(Option.some(token)), (answer) =>
            Option.match(answer.refreshed, {
              onNone: () => accessToken(false),
              onSome: unlessRevoked,
            }),
          ),
      }).pipe(orTokenInMemory, Effect.flatMap(issue), Effect.map(Option.getOrNull)),
    );

  const adopt = Effect.fn("Auth.adopt")(function* (next: Option.Option<StoredSession>) {
    yield* setSession(next);
    yield* Ref.set(failing, Option.none());
    yield* transport.setAuth(
      Option.isSome(next) ? tokenSource : null,
      Option.flatMap(next, sessionOf),
    );
    yield* SubscriptionRef.set(status, Option.isSome(next) ? "signedIn" : "signedOut");
    yield* SubscriptionRef.set(reconnecting, false);
  });

  /**
   * Keeps `seen` after the server failed to renew it, until it has failed
   * `REFRESH_FAILURES_BEFORE_RECONNECTING` refreshes in a row over `refreshFailureLimit` of
   * retrying. A refresh that could not reach the server, or was told to wait, ends the run: the
   * server may be back, and nothing else worked before then.
   */
  const failed =
    (seen: StoredSession) =>
    (error: CallError | SignInWaiting): Effect.Effect<RefreshOutcome> =>
      Effect.gen(function* () {
        const now = yield* Clock.monotonicTimeNanos;

        const run = yield* Ref.modify(failing, (previous) => {
          const next = Option.match(
            Option.filter(
              previous,
              (last) =>
                last.session === seen &&
                Number(now - last.lastNanos) / 1e6 <= Duration.toMillis(RETRY_GAP_LIMIT),
            ),
            {
              onNone: () => ({ session: seen, failures: 1, failingMillis: 0, lastNanos: now }),
              onSome: (last) => ({
                session: seen,
                failures: last.failures + 1,
                failingMillis: last.failingMillis + Number(now - last.lastNanos) / 1e6,
                lastNanos: now,
              }),
            },
          );

          return [next, Option.some(next)] as const;
        });

        if (
          run.failures < REFRESH_FAILURES_BEFORE_RECONNECTING ||
          run.failingMillis < Duration.toMillis(refreshFailureLimit)
        ) {
          return yield* kept();
        }

        if (!(yield* SubscriptionRef.get(reconnecting))) {
          yield* Effect.logWarning("Auth.refreshStalled").pipe(
            Effect.annotateLogs({
              failures: run.failures,
              failingForMillis: Math.round(run.failingMillis),
              reason: error.message,
            }),
          );
        }

        return RefreshOutcome.Stalled();
      });

  const unreached = (): Effect.Effect<RefreshOutcome> =>
    Ref.set(failing, Option.none()).pipe(Effect.andThen(kept()));

  const requestRefresh = (seen: StoredSession): Effect.Effect<RefreshOutcome> =>
    requestTokens({ refreshToken: Redacted.value(seen.refreshToken) }, RefreshResult).pipe(
      Effect.map(
        Option.match({
          onNone: () => RefreshOutcome.Refused(),
          onSome: (renewed) => RefreshOutcome.Renewed({ session: renewed }),
        }),
      ),
      Effect.tap(() => Ref.set(failing, Option.none())),
      Effect.timeoutOption(REFRESH_TIMEOUT),
      Effect.flatMap(Option.match({ onNone: unreached, onSome: Effect.succeed })),
      Effect.catchTags({
        Unauthenticated: refused,
        Forbidden: refused,
        Expired: refused,
        TransportError: unreached,
        RateLimited: unreached,
        NotFound: failed(seen),
        InvalidArgs: failed(seen),
        Conflict: failed(seen),
        Internal: failed(seen),
        ProtocolError: failed(seen),
        SignInWaiting: failed(seen),
      }),
    );

  /**
   * Ends `ended` on the server; whether the server confirmed it. With `revoke`, any of the
   * session's refresh tokens ends it, however other clients rotated them since. Without it, the
   * session's token signs it out, renewed first when it is about to expire.
   */
  const endOnServer = (ended: StoredSession): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (options.revoke !== undefined) {
        yield* callGateway(
          options.revoke,
          { refreshToken: Redacted.value(ended.refreshToken) },
          Option.none(),
          "mutation",
        );

        return true;
      }

      const now = yield* Clock.currentTimeMillis;

      const token = isExpiring(Redacted.value(ended.token), now)
        ? Option.map(
            yield* requestTokens(
              { refreshToken: Redacted.value(ended.refreshToken) },
              RefreshResult,
            ),
            (renewed) => renewed.token,
          )
        : Option.some(ended.token);

      if (Option.isSome(token)) yield* callGateway(SIGN_OUT, {}, token);

      return true;
    }).pipe(
      Effect.timeout(SERVER_SIGN_OUT_TIMEOUT),
      Effect.catch((error) =>
        options.revoke === undefined && SESSION_GONE.some((tag) => Predicate.isTagged(error, tag))
          ? Effect.succeed(true)
          : Effect.logWarning("Auth.serverSignOutFailed").pipe(
              Effect.annotateLogs({ reason: error.message }),
              Effect.as(false),
            ),
      ),
    );

  /**
   * Ends `ended` on the server. A sign-out (`signedOut`) is retried until the server confirms it or
   * another client records that it did. Until its revocation is stored (`recorded`), each try
   * writes it again, and nothing but the server's answer stops the retries. A renewal that was let
   * go of gets one attempt.
   */
  const endUntilConfirmed = (
    ended: StoredSession,
    signedOut: boolean,
    recorded: boolean,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const stored = yield* Ref.make(recorded);

      return yield* Effect.gen(function* () {
        if (signedOut && !(yield* Ref.get(stored))) {
          const wrote = yield* Effect.exit(storage.revoke(ended));

          yield* Ref.set(stored, Exit.isSuccess(wrote));
        }

        if (signedOut && (yield* Ref.get(stored))) {
          const state = yield* readRevocation(ended);

          // A store that cannot be read proves nothing either way, so this round asks no one.
          if (Option.isNone(state)) return false;

          if (state.value === "confirmed") return true;
        }

        if (yield* endOnServer(ended)) {
          if (signedOut) {
            yield* storage
              .confirmRevoked(ended)
              .pipe(Effect.catchTag("TokenStorageError", logStorageFailure));
          }

          return true;
        }

        return !signedOut;
      }).pipe(Effect.repeat({ schedule: renewalSchedule, until: (done) => done }));
    }).pipe(Effect.asVoid);

  /**
   * Ends `ended` on the server in the background, once per session, starting after `wait`. A
   * client that learned of another's sign-out waits, so the signing-out client usually confirms it
   * and the others send nothing.
   */
  const endInBackground = (
    ended: StoredSession,
    signedOut: boolean,
    wait: Duration.Duration = Duration.zero,
    recorded = true,
  ): Effect.Effect<void> =>
    Effect.asVoid(
      FiberMap.run(
        ending,
        `${signedOut ? "signOut" : "letGo"}:${Option.getOrElse(sessionOf(ended), () => Redacted.value(ended.refreshToken))}`,
        Effect.delay(endUntilConfirmed(ended, signedOut, recorded), wait),
        { onlyIfMissing: true },
      ),
    );

  const resumePendingSignOuts = Effect.gen(function* () {
    for (const ended of yield* storage.pendingSignOuts) {
      yield* endInBackground(ended, true, Duration.seconds(1));
    }
  });

  /**
   * Stops using `revoked` at once and takes whatever the store holds now, such as a later sign-in.
   * Only a sign-out the store keeps pending is ended on the server; one the server confirmed, or a
   * session the store no longer holds, ends nothing there.
   */
  const drop = Effect.fn("Auth.drop")(function* (
    revoked: StoredSession,
    state: TokenStorage.Revocation,
  ) {
    if (Option.exists(yield* heldSession, (held) => isSameSession(held, revoked))) {
      const stored = yield* storage.load.pipe(
        Effect.catchTag("TokenStorageError", (error) =>
          logStorageFailure(error).pipe(Effect.as(Option.none<StoredSession>())),
        ),
      );

      yield* Ref.set(lastStored, stored);
      yield* adopt(Option.filter(stored, (held) => !isSameSession(held, revoked)));
    }

    if (state === "pending") yield* endInBackground(revoked, true, Duration.seconds(1));
  });

  const commitRefresh = Effect.fn("Auth.commitRefresh")(function* (
    seen: StoredSession,
    outcome: RefreshOutcome,
  ) {
    const current = yield* heldSession;

    if (Option.isNone(current) || current.value !== seen) {
      // The refresh renewed a session this client has let go of, so end it on the server, unless
      // it is the session held now: signing in again with an API key reuses the key's session.
      if (
        RefreshOutcome.$is("Renewed")(outcome) &&
        !Option.exists(current, (held) => isSameSession(held, outcome.session))
      ) {
        yield* endInBackground(outcome.session, false);
      }

      return Option.map(current, (held) => held.token);
    }

    return yield* RefreshOutcome.$match(outcome, {
      Renewed: ({ session: renewed }) =>
        Effect.gen(function* () {
          const expected = Option.getOrElse(yield* Ref.get(lastStored), () => seen);

          const wrote = yield* storage
            .renew(expected, renewed)
            .pipe(Effect.tapError(() => holdRenewed(renewed)));

          if (!wrote) return yield* giveWayToStore();
          yield* Ref.set(lastStored, Option.some(renewed));
          const state = yield* storage.revocation(renewed);

          if (state !== "none") {
            yield* drop(renewed, state);

            return Option.none<Redacted.Redacted>();
          }

          yield* holdRenewed(renewed);

          return Option.some(renewed.token);
        }),
      Refused: () =>
        Effect.gen(function* () {
          const stored = yield* storage.load;

          if (Option.exists(stored, (held) => isSameSession(held, seen))) {
            // Another client renewed this session first, so its refresh token is the live one.
            if (!TokenStorage.sameStored(stored, yield* Ref.get(lastStored))) {
              return yield* giveWayToStore();
            }
          } else if (Option.isSome(stored)) {
            // The store holds another session now, such as a later sign-in on this device.
            yield* adoptStored(stored);

            return yield* currentToken;
          }

          // A refused refresh token proves nothing about the session, which may still be live, so
          // it is signed out like any other and ended on the server, but only while the store
          // still holds it.
          yield* adopt(Option.none());
          const ended = yield* Effect.exit(storage.revokeHeld(seen));

          if (Exit.isSuccess(ended) && ended.value) {
            yield* endInBackground(seen, true, Duration.zero, true);
          }

          return Option.none<Redacted.Redacted>();
        }),
      Kept: () => Effect.succeedSome(seen.token),
      Stalled: () => runSignedOut(seen).pipe(Effect.as(Option.none<Redacted.Redacted>())),
    });
  }, committing.withPermits(1));

  /**
   * Hands the connection no token, so it stops waiting for one and runs signed out, public
   * queries included, while the session stays stored and is renewed in the background.
   */
  const runSignedOut = Effect.fn("Auth.runSignedOut")(function* (seen: StoredSession) {
    if (yield* SubscriptionRef.get(reconnecting)) return;
    yield* SubscriptionRef.set(reconnecting, true);
    yield* transport.setAuth(null, sessionOf(seen));
    yield* FiberHandle.run(renewal, renewInBackground(seen));
  });

  const reconnect = Effect.gen(function* () {
    if (!(yield* SubscriptionRef.get(reconnecting))) return;
    yield* transport.setAuth(tokenSource, Option.flatMap(yield* heldSession, sessionOf));
    yield* SubscriptionRef.set(reconnecting, false);
    yield* Effect.logInfo("Auth.reconnected");
  });

  const holdRenewed = (renewed: StoredSession) =>
    setSession(Option.some(renewed)).pipe(Effect.andThen(reconnect));

  /**
   * Adopts what another writer put in the store. The same session takes the renewed tokens without
   * touching the connection or the status; another session, or none, goes through `adopt`. It
   * never saves, clears, or ends a session on the server, because the writer did that.
   */
  const adoptStored = Effect.fn("Auth.adoptStored")(function* (
    stored: Option.Option<StoredSession>,
  ) {
    if (TokenStorage.sameStored(stored, yield* Ref.getAndSet(lastStored, stored))) return;
    const held = yield* heldSession;

    if (TokenStorage.sameStored(stored, held)) return;

    if (Option.isSome(stored) && Option.isSome(held) && isSameSession(held.value, stored.value)) {
      yield* setSession(stored);
      yield* Ref.set(failing, Option.none());
      yield* reconnect;
    } else {
      yield* adopt(stored);
    }
  });

  /** Follows another writer. A held session that another client revoked is dropped. */
  const follow = Effect.fn("Auth.follow")(function* () {
    yield* resumePendingSignOuts;
    const held = yield* heldSession;

    if (Option.isSome(held)) {
      const state = yield* storage.revocation(held.value);

      if (state !== "none") yield* drop(held.value, state);
    }

    yield* adoptStored(yield* storage.load);
  }, committing.withPermits(1));

  const giveWayToStore = Effect.fn("Auth.giveWayToStore")(function* () {
    yield* adoptStored(yield* storage.load);

    return yield* currentToken;
  });

  /**
   * Retries the refresh of `seen` until the server renews or refuses it, or the session changes,
   * waiting longer each time up to the schedule's limit.
   */
  const renewInBackground = (seen: StoredSession): Effect.Effect<void> =>
    Effect.gen(function* () {
      const current = yield* heldSession;

      if (!(yield* SubscriptionRef.get(reconnecting)) || !Option.contains(current, seen)) {
        return false;
      }

      const { finished: generation } = yield* Ref.get(lastAttempt);

      yield* refresh(seen, generation, true).pipe(
        Effect.catchTag("TokenStorageError", logStorageFailure),
      );

      return yield* SubscriptionRef.get(reconnecting);
    }).pipe(
      Effect.repeat({ schedule: renewalSchedule, while: (again) => again }),
      Effect.delay(Duration.seconds(1)),
      Effect.asVoid,
    );

  /** Refreshes `seen` unless another call already did; the caller holds the `refreshing` permit. */
  const refreshHeld = Effect.fn("Auth.refresh")(function* (
    seen: StoredSession,
    generation: number,
    forced: boolean,
  ) {
    const current = yield* heldSession;

    if (Option.isNone(current) || current.value !== seen) {
      return Option.map(current, (held) => held.token);
    }

    const last = yield* Ref.get(lastAttempt);

    const keptSince =
      last.finished !== generation &&
      Option.exists(last.session, (tried) => tried === seen) &&
      (last.forced || !forced);

    if (keptSince) return Option.some(seen.token);

    const outcome = yield* requestRefresh(seen);

    yield* Ref.update(lastAttempt, (previous) => ({
      finished: previous.finished + 1,
      session: Option.some(seen),
      forced,
    }));

    return yield* commitRefresh(seen, outcome);
  });

  const refresh = (seen: StoredSession, generation: number, forced: boolean) =>
    refreshing.withPermits(1)(refreshHeld(seen, generation, forced));

  /**
   * `token` stamped as a request carries it: with the generation now while it is the held
   * session's, or as older than the held session when it was renewed before reaching the request.
   */
  function issue(
    token: Option.Option<Redacted.Redacted>,
  ): Effect.Effect<Option.Option<ConvexTransport.IssuedToken>> {
    return Effect.map(Ref.get(epoch), (now) =>
      Option.map(token, (sent) => ({
        token: Redacted.value(sent),
        session: TokenStorage.subjectOf(sent),
        generation: Option.exists(
          now.held,
          (held) => Redacted.value(held.token) === Redacted.value(sent),
        )
          ? now.generation
          : now.heldSince - 1,
      })),
    );
  }

  /**
   * Refreshes `held` once for the refusals of generation `now`, unless the session moved on while
   * the refresh waited its turn. A refresh that kept the session moves the generation on too, so
   * the refusals of requests sent before it finished share it instead of refreshing again.
   */
  const refreshForRefusal = (now: Epoch, held: StoredSession) =>
    refreshing.withPermits(1)(
      Effect.gen(function* () {
        if ((yield* Ref.get(epoch)).generation !== now.generation) return yield* currentToken;
        const { finished } = yield* Ref.get(lastAttempt);

        return yield* refreshHeld(held, finished, true).pipe(
          Effect.ensuring(
            Ref.update(epoch, (after) =>
              after.heldSince > now.generation
                ? after
                : { ...after, generation: after.generation + 1 },
            ),
          ),
        );
      }),
    );

  /**
   * The one refresh for the refusals of generation `now`: this refusal starts it unless another
   * already has, and awaits it either way. It runs in the engine's scope, so a refusal that stops
   * waiting leaves it running for the others, and a closing scope ends the wait of every refusal
   * with the interruption.
   */
  const sharedRefresh = (now: Epoch, held: StoredSession) =>
    Effect.gen(function* () {
      const fresh = yield* Deferred.make<
        Option.Option<Redacted.Redacted>,
        TokenStorage.TokenStorageError
      >();

      const [done, started] = yield* Ref.modify(
        inflight,
        (
          current,
        ): readonly [readonly [RefusalRefresh["done"], boolean], Option.Option<RefusalRefresh>] =>
          Option.isSome(current) && current.value.generation === now.generation
            ? [[current.value.done, false], current]
            : [[fresh, true], Option.some({ generation: now.generation, done: fresh })],
      );

      if (started) {
        const running = yield* Effect.forkIn(
          refreshForRefusal(now, held).pipe(
            Effect.ensuring(
              Ref.update(inflight, (current) =>
                Option.exists(current, (entry) => entry.done === fresh) ? Option.none() : current,
              ),
            ),
          ),
          scope,
        );

        // The waiters hear every end of the refresh, an interruption included, as when the engine's
        // scope closes while it is out, even before it began.
        running.addObserver((exit) => {
          Deferred.doneUnsafe(fresh, exit);
        });
      }

      return yield* Deferred.await(done);
    });

  /**
   * `refuse`, with the token the refresh answered when this refusal ran or shared one: none once
   * the server has failed every refresh for a while. It decides from the session held now and
   * waits on nothing but the refresh of its own generation.
   */
  const refuseHeld = Effect.fn("Auth.refuse")(function* (
    rejected: Option.Option<ConvexTransport.IssuedToken>,
  ): Effect.fn.Return<RefusalAnswer, TokenStorage.TokenStorageError> {
    const now = yield* Ref.get(epoch);

    if (Option.isNone(now.held)) {
      return { refusal: "ended", refreshed: Option.none() };
    }

    const held = now.held.value;

    const sent = Option.filter(rejected, (token) =>
      ConvexTransport.sameSession(token.session, sessionOf(held)),
    );

    if (Option.isNone(sent)) {
      return { refusal: "elsewhere", refreshed: Option.none() };
    }

    if (sent.value.generation < now.heldSince) {
      return { refusal: "renewed", refreshed: Option.none() };
    }

    if (sent.value.generation < now.generation) {
      return { refusal: "stands", refreshed: Option.none() };
    }

    const token = yield* sharedRefresh(now, held);
    const ended = Option.isNone(yield* heldSession);

    return {
      refusal: ended ? "ended" : "stands",
      refreshed: Option.some(token),
    };
  });

  function accessToken(
    forceRefresh: boolean,
  ): Effect.Effect<Option.Option<Redacted.Redacted>, TokenStorage.TokenStorageError> {
    return Effect.gen(function* () {
      const current = yield* heldSession;

      if (Option.isNone(current)) return Option.none();
      const { finished: generation } = yield* Ref.get(lastAttempt);
      const now = yield* Clock.currentTimeMillis;

      const token =
        !forceRefresh && !isExpiring(Redacted.value(current.value.token), now)
          ? Option.some(current.value.token)
          : yield* refresh(current.value, generation, forceRefresh);

      return yield* unlessRevoked(token);
    });
  }

  /**
   * `token`, unless the session held now was revoked, which drops it. A check that cannot read
   * the store gives no token, so none leaves unchecked, but proves nothing about the session: the
   * client keeps it, ends nothing, and hands its token out again once the store reads.
   */
  function unlessRevoked(
    token: Option.Option<Redacted.Redacted>,
  ): Effect.Effect<Option.Option<Redacted.Redacted>> {
    return Effect.gen(function* () {
      const held = yield* heldSession;

      if (Option.isNone(token) || Option.isNone(held)) return token;
      const state = yield* readRevocation(held.value);

      if (Option.isNone(state)) return Option.none();

      if (state.value === "none") return token;
      yield* committing.withPermits(1)(drop(held.value, state.value));

      return Option.none();
    });
  }

  /** The revocation of `held`; none while the store cannot be read. */
  function readRevocation(
    held: StoredSession,
  ): Effect.Effect<Option.Option<TokenStorage.Revocation>> {
    return storage.revocation(held).pipe(
      Effect.asSome,
      Effect.catchTag("TokenStorageError", (error) =>
        logStorageFailure(error).pipe(Effect.as(Option.none<TokenStorage.Revocation>())),
      ),
    );
  }

  const throughBoundary = Effect.fn("Auth.throughBoundary")(function* (
    route: { readonly url: string; readonly fetch?: typeof fetch },
    request: SignInRequest,
  ) {
    const body = yield* decodeJson(request).pipe(
      Effect.mapError(
        (cause) =>
          new ProtocolError({
            operation: SIGN_IN,
            message: "Protocol error in auth:signIn: the sign-in's params are not JSON",
            cause,
          }),
      ),
    );

    const sent: MediaHttp.MediaRequest = {
      operation: SIGN_IN,
      url: route.url,
      method: "POST",
      body: Option.some(body),
      bearer: Option.none(),
    };

    const response = yield* MediaHttp.send(sent, route.fetch);

    if (response.ok) return response.body;
    const waiting = decodeWaiting(response.body);

    if (Option.isSome(waiting)) {
      return yield* new SignInWaiting({
        state: waiting.value.code,
        message: waiting.value.message,
      });
    }

    return yield* MediaHttp.commandFailureOf(sent, response);
  });

  const signInTokens = (request: SignInRequest) =>
    SignInRoute.$match(options.signIn ?? straight, {
      Direct: ({ prepare }) =>
        prepare(request).pipe(
          Effect.flatMap((prepared) =>
            requestTokens({ provider: prepared.provider, params: prepared.params }, SignInResult),
          ),
        ),
      Boundary: (route) =>
        throughBoundary(route, request).pipe(
          Effect.flatMap((raw) => decodeTokens(raw, SignInResult)),
        ),
    });

  /**
   * Signs `opened` out after its connection refused it or never answered, and whether it did: a
   * session another sign-in replaced meanwhile is left alone, and only a store that still holds it
   * is cleared and ended on the server.
   */
  const abandon = Effect.fn("Auth.abandon")(function* (opened: StoredSession) {
    return yield* committing.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* heldSession;

        if (Option.isNone(held) || !isSameSession(held.value, opened)) return false;
        const current = held.value;

        yield* adopt(Option.none());
        const ended = yield* Effect.exit(storage.revokeHeld(current));

        if (Exit.isSuccess(ended) && ended.value) {
          yield* endInBackground(current, true, Duration.zero, true);
        }

        return true;
      }),
    );
  });

  const open = Effect.fn("Auth.open")(function* (request: SignInRequest) {
    const opened = yield* signInTokens(request);

    if (Option.isNone(opened)) {
      return yield* new Unauthenticated({
        message: "Sign-in refused: the server did not accept these credentials",
      });
    }

    yield* committing.withPermits(1)(
      Effect.gen(function* () {
        yield* storage.save(opened.value);
        yield* Ref.set(lastStored, opened);
        yield* adopt(opened);
      }),
    );

    // A sign-in ends once the connection runs as the new session, so the next call never gets an
    // answer meant for the earlier session, such as a query's refusal from while signed out.
    const answered = yield* transport.authenticated.pipe(Effect.timeoutOption(AUTHENTICATION_WAIT));

    if (Option.exists(answered, (answer) => answer !== "refused")) return undefined;

    // A connection that refused the session's token, or never answered it, leaves no session
    // half signed in: the session is signed out as a refused password leaves it, unless a later
    // sign-in replaced it meanwhile, which stands.
    if (!(yield* abandon(opened.value))) return undefined;

    return yield* Option.match(answered, {
      onNone: () =>
        Effect.fail(
          new TransportError({
            operation: SIGN_IN,
            message: `Transport failed during ${SIGN_IN}: the server did not take the new session within ${Duration.format(AUTHENTICATION_WAIT)}`,
            cause: null,
          }),
        ),
      onSome: () =>
        Effect.fail(
          new Unauthenticated({
            message: "Sign-in refused: the server did not accept the new session's token",
          }),
        ),
    });
  });

  /**
   * Revokes the session in the store first, so every client stops using it, then ends it on the
   * server. Where the store keeps the sign-out pending for any client to finish, this returns once
   * it is stored and the server is told in the background; otherwise it waits for one attempt and
   * retries in the background while the server cannot confirm it.
   */
  const signOut = Effect.fn("Auth.signOut")(function* () {
    const { ended, revoked } = yield* committing.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* heldSession;

        const exit = yield* Effect.exit(
          Option.match(current, { onNone: () => Effect.void, onSome: storage.revoke }),
        );

        yield* adopt(Option.none());

        return { ended: current, revoked: exit };
      }),
    );

    if (Option.isNone(ended)) return yield* revoked;

    const handedOver =
      Exit.isSuccess(revoked) &&
      (yield* storage.signOutPending(ended.value).pipe(Effect.orElseSucceed(() => false)));

    if (handedOver) {
      yield* endInBackground(ended.value, true);
    } else if (yield* endOnServer(ended.value)) {
      yield* storage
        .confirmRevoked(ended.value)
        .pipe(Effect.catchTag("TokenStorageError", logStorageFailure));
    } else {
      yield* endInBackground(ended.value, true, Duration.seconds(1), Exit.isSuccess(revoked));
    }

    return yield* revoked;
  });

  const stored = yield* storage.load.pipe(
    Effect.catchTag("TokenStorageError", (error) =>
      storage.shared === true
        ? logStorageFailure(error).pipe(Effect.as(Option.none<StoredSession>()))
        : Effect.fail(error),
    ),
  );

  yield* Ref.set(lastStored, stored);
  yield* adopt(stored);
  yield* Effect.forkIn(
    Stream.runForEach(storage.changed, () =>
      follow().pipe(
        Effect.retry({ times: 1, schedule: Schedule.spaced(Duration.seconds(1)) }),
        Effect.catchTag("TokenStorageError", logStorageFailure),
      ),
    ),
    scope,
  );

  const engine: Engine = {
    status: SubscriptionRef.changes(status),
    currentStatus: SubscriptionRef.get(status),
    reconnecting: SubscriptionRef.changes(reconnecting),
    isReconnecting: SubscriptionRef.get(reconnecting),
    currentIdentity: Effect.map(heldSession, Option.flatMap(sessionOf)),
    identity: Stream.changes(SubscriptionRef.changes(identity)),
    open,
    signOut: signOut(),
    accessToken,
    held: Effect.flatMap(currentToken, issue),
    issue: Effect.flatMap(accessToken(false), issue),
    refuse: (rejected) => Effect.map(refuseHeld(rejected), (answer) => answer.refusal),
    // Under the permit, so no other session is adopted between reading the held one and naming it.
    catchUp: committing.withPermits(1)(
      Effect.gen(function* () {
        const held = yield* heldSession;

        if (Option.isNone(held) || (yield* SubscriptionRef.get(reconnecting))) return;
        yield* transport.setAuth(tokenSource, sessionOf(held.value));
      }),
    ),
  };

  return engine;
});

/**
 * `waiting` from a sign-in that should never wait, such as a password: the server is not the one
 * this client was built for.
 */
export const unexpectedWaiting = (waiting: SignInWaiting): ProtocolError =>
  new ProtocolError({
    operation: SIGN_IN,
    message: `Protocol error in auth:signIn: the server answered ${waiting.state}`,
    cause: waiting,
  });
