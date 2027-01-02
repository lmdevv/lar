import type { FunctionPath } from "@lar-media/contracts/command";
import {
  CommandFailure,
  commandError,
  Internal,
  NotFound,
  Unauthenticated,
} from "@lar-media/contracts/errors";
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import type { AuthTokenFetcher, ConnectionState as ClientConnectionState } from "convex/browser";
import type { FunctionReference } from "convex/server";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Value } from "convex/values";
import {
  Cause,
  Context,
  Data,
  Duration,
  Effect,
  Equivalence,
  Layer,
  Option,
  Queue,
  Result,
  Schema,
  Stream,
} from "effect";

import type { CallError } from "./sdk-errors";
import { ProtocolError, TransportError } from "./sdk-errors";

/** How a Convex function runs. */
export type FunctionKind = "query" | "mutation" | "action";

/** Encoded arguments: every command takes one JSON object. */
export type WireArgs = Schema.JsonObject;

/**
 * A token as the session handed it out: the session it belongs to and the session's generation
 * then. A refusal is read back against it, so a refusal of an older token never refreshes or ends
 * a newer session, and a request one person made is never sent again as another.
 */
export interface IssuedToken {
  readonly token: string;
  /** The session the token was minted for, named by its subject; none for a token without one. */
  readonly session: Option.Option<string>;
  /** The session's generation when it handed the token out. */
  readonly generation: number;
}

/**
 * Supplies the token for a request, or null when signed out. With `refused`, the server rejected
 * that token: the source renews the session unless it has moved on since, then answers the token
 * to send now.
 */
export type AuthTokenSource = (refused: Option.Option<IssuedToken>) => Promise<IssuedToken | null>;

/** A source that always answers `token`, for a caller that holds one token of its own. */
export const fixedToken =
  (token: string): AuthTokenSource =>
  () =>
    Promise.resolve({ token, session: Option.none(), generation: 0 });

/**
 * What the server answered a connection's token source: it took the token, or refused every
 * token the connection could get; `none` when there is nothing to answer, as for a connection
 * that authenticates each request, or one with no source.
 */
export type Authentication = "accepted" | "refused" | "none";

/** The token a request carried, as far as its connection can tell. */
export type SentWith = Data.TaggedEnum<{
  /** The request carried `issued`, or went out signed out when none. */
  Token: { readonly issued: Option.Option<IssuedToken> };
  /**
   * The connection's token changed, or was being fetched, while the request was out, so which
   * token it carried is not known. A refusal of it says nothing about the session held now.
   */
  Unsettled: {};
}>;

/** Constructors and matchers for `SentWith`. */
export const SentWith = Data.taggedEnum<SentWith>();

/**
 * Told the token a request carried, each time the connection learns it. A connection that cannot
 * tell yet says nothing.
 */
export type Attached = (sent: SentWith) => void;

const attachNothing: Attached = () => undefined;

/**
 * Whether two tokens' subjects name one session. Tokens without a subject cannot be told apart,
 * so they count as one session.
 */
export const sameSession = Option.makeEquivalence(Equivalence.strictEqual<string>());

/** What the caller of a mutation or action hears when its session ended before it was sent. */
const endedUnsent = (): Error =>
  new Error("the session ended before this was sent, so it has not run");

/** What the caller of a mutation or action hears when its session ended before the answer came. */
const sessionEnded = (): Error =>
  new Error("the session ended before the server answered, so this may or may not have run");

/** Stops a subscription. */
export type Unsubscribe = () => void;

/** How a lasting connection to the core stands, as its client last saw it. */
export interface ConnectionState {
  /** The socket is open. */
  readonly connected: boolean;
  /** Changes submitted by this client that the core has yet to acknowledge. */
  readonly pendingMutations: number;
  /**
   * When the oldest mutation or action still waiting for its answer went out, in epoch
   * milliseconds; null when none waits. One that waits long with the socket open says the server
   * stopped answering without closing it.
   */
  readonly waitingSince: number | null;
}

/**
 * The calls one Convex client offers, as plain Promises and callbacks. Adapters reject with
 * whatever the client threw; `ConvexTransport` translates it.
 */
export interface ClientAdapter {
  /** Runs a function once; a query stops once `signal` aborts. */
  readonly call: (
    kind: FunctionKind,
    path: FunctionPath,
    args: WireArgs,
    signal: AbortSignal,
    attached: Attached,
  ) => Promise<Value>;
  /** Every result of a query; `attached` hears the token each result or failure answered. */
  readonly subscribe: (
    path: FunctionPath,
    args: WireArgs,
    onValue: (value: Value) => void,
    onError: (error: Error) => void,
    attached: Attached,
  ) => Unsubscribe;
  /**
   * Resolves once the client uses `source`, or no source when null, for `session`: the session the
   * calls from now on are made in, none while signed out. A change of it fails every mutation and
   * action not answered yet. A closed WebSocket client takes nothing and never asks `source`.
   */
  readonly setAuth: (
    source: AuthTokenSource | null,
    session: Option.Option<string>,
  ) => Promise<void>;
  /**
   * Resolves once the server has answered the client's current token source, with its answer;
   * at once, with `none`, for a client that authenticates each request or has no source.
   */
  readonly authenticated: () => Promise<Authentication>;
  /**
   * Calls `listener` with the connection's state now and on each change. A client that opens no
   * lasting connection never calls it.
   */
  readonly connection: (listener: (state: ConnectionState) => void) => Unsubscribe;
  readonly close: () => Promise<void>;
}

/**
 * Calls Convex functions by path with typed failures. Results are what Convex's client decodes:
 * JSON, plus the bigints, ArrayBuffers, NaN, infinities, and -0 the wire can carry.
 */
export interface Interface {
  /** Runs a query, mutation, or action once; `attached` hears the token it was sent with. */
  readonly call: (
    kind: FunctionKind,
    path: FunctionPath,
    args: WireArgs,
    attached?: Attached,
  ) => Effect.Effect<Value, CallError>;
  /**
   * Every result of a query as it changes; `attached` hears the token each result or failure
   * answered. The stream ends only by failing or being interrupted.
   */
  readonly subscribe: (
    path: FunctionPath,
    args: WireArgs,
    attached?: Attached,
  ) => Stream.Stream<Value, CallError>;
  /**
   * Uses `source` for the auth token of every later call; null signs the connection out. `session`
   * is the session those calls are made in, named by its subject as `IssuedToken.session` is: none
   * while signed out, and the one still held while its connection only runs signed out for now.
   *
   * A mutation or action never runs in another session than the one it was made in. One the server
   * has not answered when `session` changes fails with `TransportError`, whose message says
   * whether it may have run; subscriptions and queries go on and answer as the new session.
   */
  readonly setAuth: (
    source: AuthTokenSource | null,
    session: Option.Option<string>,
  ) => Effect.Effect<void>;
  /**
   * Waits until the server has answered the connection's current token source, so a call made then
   * runs as that session and no answer under an earlier token reaches it, and tells what it
   * answered. A connection that authenticates each request, or has no source, answers `none` at
   * once.
   */
  readonly authenticated: Effect.Effect<Authentication>;
  /**
   * The connection's state now and on each change; it never ends. Empty of changes for a
   * connection that opens per request.
   */
  readonly connection: Stream.Stream<ConnectionState>;
}

/** The connection to the core's Convex deployment. */
export class ConvexTransport extends Context.Service<ConvexTransport, Interface>()(
  "@lar-media/sdk/ConvexTransport",
) {}

const HttpFailure = Schema.Struct({ code: Schema.String, message: Schema.String });

const decodeHttpFailure = Schema.decodeUnknownOption(Schema.fromJsonString(HttpFailure));

const decodeCommandFailure = Schema.decodeUnknownResult(CommandFailure);

const AUTH_FAILURE = /auth|token|jwt|identity/iu;

const isTokenRejection = (error: Error): boolean => {
  const http = decodeHttpFailure(error.message);

  return Option.isSome(http) && AUTH_FAILURE.test(http.value.code);
};

const ID_VALIDATION_FAILURES = [
  /ArgumentValidationError[\s\S]*^Validator: v\.id\("[^"]+"\)$/mu,
  /ArgumentValidationError: Found ID "[^"]*" from table `[^`]*`, which does not match the table name in validator `v\.id\("[^"]+"\)`/u,
] as const;

const isRejectedId = (message: string): boolean =>
  ID_VALIDATION_FAILURES.some((pattern) => pattern.test(message));

/**
 * Translates what a Convex client threw. `ConvexError` data carries a command failure; a token
 * Convex could not verify means the session is gone; an argument that is not an ID of its table
 * names no record, so the call is not found, whichever of its ID arguments it was (screens
 * that pass several IDs check the others first, as `RequireProfile` does for the profile); any
 * other "Server Error" is a function that crashed; anything else is the network.
 */
export const translateFailure = (operation: string, cause: unknown): CallError => {
  if (cause instanceof ConvexError) {
    const failure = decodeCommandFailure(cause.data);

    return Result.isSuccess(failure)
      ? commandError(failure.success)
      : new ProtocolError({
          operation,
          message: `Protocol error in ${operation}: the server's failure carries no known code`,
          cause,
        });
  }

  if (!(cause instanceof Error)) {
    return new TransportError({
      operation,
      message: `Transport failed during ${operation}`,
      cause,
    });
  }

  if (isTokenRejection(cause)) {
    return new Unauthenticated({ message: "The server rejected the session; sign in again" });
  }

  if (
    isRejectedId(cause.message) ||
    (operation === "core/guests/links:create" &&
      /ArgumentValidationError: .*\nPath: \.target\nValue: \{item: .*\nValidator: v\.union\(.*v\.id\(/u.test(
        cause.message,
      ))
  ) {
    return new NotFound({ message: "No such item: nothing has that ID" });
  }

  if (cause.message.includes("Server Error")) {
    return new Internal({ message: `The server failed while running ${operation}` });
  }

  return new TransportError({
    operation,
    message: `Transport failed during ${operation}: ${cause.message}`,
    cause,
  });
};

const toError = (cause: unknown): Error =>
  cause instanceof Error ? cause : new Error("Convex client failure", { cause });

/**
 * Whether `value` is an object made as `{}` or with no prototype; Convex's client builds every
 * object in a result as `{}`.
 */
const isPlainObject = (value: Value): value is { [key: string]: Value | undefined } => {
  if (value === null || Array.isArray(value)) return false;

  // A primitive's prototype is its wrapper's (`Number.prototype` for 1), so it never passes.
  const prototype: unknown = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
};

/**
 * Whether `next` is the same result as `last`, failing closed: true only when this understands
 * every value in both and finds them equal. Results are what Convex's client decodes from the wire
 * (`jsonToConvex`): JSON, plus bigints, ArrayBuffers, NaN, the infinities, and -0.
 *
 * - Nulls, booleans, numbers, strings, and bigints compare with `Object.is`. NaN is the same as
 *   NaN, so an answer holding one is not a change each time it arrives. -0 differs from 0: the wire
 *   keeps them apart and code can tell them apart (`1 / x`, `Object.is`).
 * - Arrays and plain objects compare by their contents, keys in any order, and stop at the first
 *   difference. A hole or an `undefined` counts as a difference.
 * - Anything else, bytes and class instances included, is the same only as itself.
 */
const sameResult = (last: Value, next: Value): boolean => {
  if (Object.is(last, next)) return true;

  if (Array.isArray(last)) {
    if (!Array.isArray(next) || last.length !== next.length) return false;

    for (let index = 0; index < last.length; index += 1) {
      const mine = last[index];
      const other = next[index];

      if (mine === undefined || other === undefined || !sameResult(mine, other)) return false;
    }

    return true;
  }

  if (!isPlainObject(last) || !isPlainObject(next)) return false;

  const keys = Object.keys(last);

  if (keys.length !== Object.keys(next).length) return false;

  for (const key of keys) {
    const mine = last[key];
    const other = next[key];

    if (mine === undefined || other === undefined || !sameResult(mine, other)) return false;
  }

  return true;
};

/** Builds the transport over one client adapter. The adapter closes when the scope does. */
export const make = (adapter: ClientAdapter): Effect.Effect<Interface> =>
  Effect.succeed(
    ConvexTransport.of({
      call: Effect.fn("ConvexTransport.call")(function* (
        kind,
        path,
        args,
        attached = attachNothing,
      ) {
        return yield* Effect.tryPromise({
          try: (signal) => adapter.call(kind, path, args, signal, attached),
          catch: (cause) => translateFailure(path, cause),
        });
      }),
      // A server sends a result equal to the last one when it runs the query again for a fresh
      // token or a new connection; the client reports it like a change, so it is dropped here.
      subscribe: (path, args, attached = attachNothing) =>
        Stream.callback<Value, CallError>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() =>
              adapter.subscribe(
                path,
                args,
                (value) => {
                  Queue.offerUnsafe(queue, value);
                },
                (error) => {
                  Queue.failCauseUnsafe(queue, Cause.fail(translateFailure(path, error)));
                },
                attached,
              ),
            ),
            (unsubscribe) => Effect.sync(unsubscribe),
          ),
        ).pipe(Stream.changesWith(sameResult)),
      setAuth: (source, session) => Effect.promise(() => adapter.setAuth(source, session)),
      authenticated: Effect.promise(() => adapter.authenticated()),
      connection: Stream.callback<ConnectionState>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() =>
            adapter.connection((state) => {
              Queue.offerUnsafe(queue, state);
            }),
          ),
          (unsubscribe) => Effect.sync(unsubscribe),
        ),
      ),
    }),
  );

/** A reference to the public function at `path`, for calling it by path. */
const reference = <Kind extends FunctionKind>(
  kind: Kind,
  path: FunctionPath,
): FunctionReference<Kind, "public", WireArgs, Value> =>
  makeFunctionReference<Kind, WireArgs, Value>(path);

interface OneShotClient {
  readonly query: (
    query: FunctionReference<"query", "public", WireArgs, Value>,
    args: WireArgs,
  ) => Promise<Value>;
  readonly mutation: (
    mutation: FunctionReference<"mutation", "public", WireArgs, Value>,
    args: WireArgs,
  ) => Promise<Value>;
  readonly action: (
    action: FunctionReference<"action", "public", WireArgs, Value>,
    args: WireArgs,
  ) => Promise<Value>;
}

/** Runs the function at `path` once on `client`, as the `kind` of function it is. */
const callByKind = (
  client: OneShotClient,
  kind: FunctionKind,
  path: FunctionPath,
  args: WireArgs,
): Promise<Value> => {
  if (kind === "query") return client.query(reference("query", path), args);

  if (kind === "mutation") return client.mutation(reference("mutation", path), args);

  return client.action(reference("action", path), args);
};

/**
 * The first result of the query at `path`, read through `subscribe`. A Convex WebSocket client
 * keeps a query until it is answered or unsubscribed, and sends it again each time it reconnects,
 * so the query is unsubscribed as soon as `signal` aborts, as when its caller stops waiting.
 */
const queryOnce = (
  subscribe: ClientAdapter["subscribe"],
  path: FunctionPath,
  args: WireArgs,
  signal: AbortSignal,
): Promise<Value> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(toError(signal.reason));

      return;
    }

    const done = new AbortController();
    let unsubscribe: Unsubscribe | undefined;

    const settle = (finish: () => void): void => {
      if (done.signal.aborted) return;
      done.abort();
      unsubscribe?.();
      finish();
    };

    signal.addEventListener(
      "abort",
      () => {
        settle(() => reject(toError(signal.reason)));
      },
      { signal: done.signal },
    );
    unsubscribe = subscribe(
      path,
      args,
      (value) => {
        settle(() => resolve(value));
      },
      (error) => {
        settle(() => reject(error));
      },
      attachNothing,
    );

    // A client holding the answer already may hand it over before `subscribe` returns.
    if (done.signal.aborted) unsubscribe();
  });

const FIRST_REFETCH_DELAY_MS = 1000;

const MAX_REFETCH_DELAY_MS = 30_000;

const sleep = (millis: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) {
      resolve();

      return;
    }

    const wake = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", wake);
      resolve();
    };

    const timer = setTimeout(wake, millis);

    signal.addEventListener("abort", wake);
  });

const unlessAborted = <A>(promise: Promise<A>, signal: AbortSignal): Promise<A | null> =>
  new Promise<A | null>((resolve, reject) => {
    if (signal.aborted) {
      resolve(null);

      return;
    }

    const abort = (): void => {
      resolve(null);
    };

    signal.addEventListener("abort", abort);
    promise
      .finally(() => {
        signal.removeEventListener("abort", abort);
      })
      .then(resolve, reject);
  });

/** Resolves once every callback already queued, timers and promise reactions alike, has run. */
const nextTask = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const signedOut: AuthTokenFetcher = () => Promise.resolve(null);

/** The token a fetcher's client holds: none until it has answered, null for none. */
interface HeldToken {
  held: Option.Option<IssuedToken | null>;
  /**
   * Whether the server has answered the source yet. Until it has, the client's results may still
   * come under the token it replaced.
   */
  answered: boolean;
  /** Resolves with the server's first answer once `answered`. */
  readonly settled: Promise<Authentication>;
  readonly answer: (accepted: boolean) => void;
  /** Moves on each time the fetcher hands the client a different token. */
  version: number;
  /** Fetches out now. */
  fetching: number;
}

/** What a client's fetchers hold at one moment, to compare with a later one. */
interface FetcherMoment {
  readonly state: HeldToken | null;
  readonly held: Option.Option<IssuedToken | null>;
  readonly version: number;
  /** A fetch or a new fetcher is on its way, so the client's token may change at any moment. */
  readonly busy: boolean;
}

/**
 * The token a request carried, from the client's fetchers as it went out (`start`) and as it was
 * answered (`end`). A WebSocket client authenticates its connection, not each request, so a
 * request carried the token held at `start` only when the client held that one token throughout.
 */
const sentOver = (start: FetcherMoment, end: FetcherMoment): SentWith =>
  start.state === end.state &&
  start.version === end.version &&
  !start.busy &&
  !end.busy &&
  start.state?.answered !== false &&
  Option.isSome(start.held)
    ? SentWith.Token({ issued: Option.fromNullishOr(start.held.value) })
    : SentWith.Unsettled();

/**
 * Token fetchers for one Convex WebSocket client, which keeps its session by one rule: a fetch
 * with `forceRefreshToken` returns a token other than the one it holds, or null to sign out.
 * Handed the same token back, the client decides refreshing failed and never schedules another
 * refresh; once that token expires, Convex closes every connection that presents it without the
 * auth error that would make the client ask again, so the connection stays down.
 *
 * The same token comes back when a refresh fails for a while, since the session keeps its token,
 * and when a refresh lands in the second the token was minted, since Convex Auth signs to the
 * second. So a forced fetch asks again, waiting longer each time, until it gets a new token or
 * none; a source whose refresh can never succeed must answer none in the end, as `Auth` does once
 * the server has failed every refresh for a while. Each ask names the token refused last, so the
 * source tries again rather than share the refresh that kept it. `install` and `retire` end every
 * earlier fetcher at once: its fetches answer null and its source is never asked again. A source
 * may already answer for the next session when the client is still about to hear of it, so a token
 * of another session than the one a fetcher was installed for answers null too. `held` names the
 * token the client uses now: none until the newest source has answered, and null while it has no
 * source.
 */
export const clientTokenFetchers = () => {
  let generation = new AbortController();
  const fetching = new Set<Promise<string | null>>();
  let installing = Promise.resolve();
  let installs = 0;
  // What the newest fetcher holds; null while the client has no source.
  let newest: HeldToken | null = null;

  const retire = (): void => {
    generation.abort();
    generation = new AbortController();
  };

  const fetcherFor = (
    source: AuthTokenSource,
    session: Option.Option<string>,
    signal: AbortSignal,
  ) => {
    // The client keeps only the answer of the fetch it started last, so that answer is the token
    // it holds, and an older fetch still asking can stop: its answer will be discarded.
    const answering = { resolve: (_answer: Authentication): void => undefined };

    const settled = new Promise<Authentication>((resolve) => {
      answering.resolve = resolve;
    });

    const state: HeldToken = {
      held: Option.none(),
      answered: false,
      settled,
      answer: (accepted) => {
        state.answered = true;
        answering.resolve(accepted ? "accepted" : "refused");
      },
      version: 0,
      fetching: 0,
    };

    let latest = 0;

    const heldToken = (): IssuedToken | null => Option.getOrNull(state.held);

    const renewed = async (
      fetch: number,
      refused: IssuedToken | null,
      delay: number,
    ): Promise<IssuedToken | null> => {
      if (delay > 0) await sleep(delay, signal);

      if (signal.aborted || fetch !== latest) return null;
      const issued = await unlessAborted(source(Option.fromNullishOr(refused)), signal);

      if (issued === null || issued.token !== heldToken()?.token || fetch !== latest) {
        return issued;
      }

      return renewed(
        fetch,
        issued,
        Math.min(Math.max(delay * 2, FIRST_REFETCH_DELAY_MS), MAX_REFETCH_DELAY_MS),
      );
    };

    const retired = (): boolean => signal.aborted;

    const fetchToken = async (forceRefreshToken: boolean): Promise<string | null> => {
      if (retired()) return null;
      latest += 1;
      const fetch = latest;

      const answered = forceRefreshToken
        ? await renewed(fetch, heldToken(), 0)
        : await unlessAborted(source(Option.none()), signal);

      const issued = answered !== null && sameSession(answered.session, session) ? answered : null;

      // Clearing auth leaves the client's scheduled refresh in place, so a retired fetcher can
      // still be asked after a sign-out, and must not hand the old session back.
      if (retired()) return null;

      if (fetch === latest) {
        if (issued?.token !== heldToken()?.token || Option.isNone(state.held)) state.version += 1;
        state.held = Option.some(issued);
      }

      return issued?.token ?? null;
    };

    const fetcher: AuthTokenFetcher = ({ forceRefreshToken }) => {
      const answer = fetchToken(forceRefreshToken);

      state.fetching += 1;
      fetching.add(answer);
      void answer
        .finally(() => {
          state.fetching -= 1;
          fetching.delete(answer);
        })
        .catch(() => undefined);

      return answer;
    };

    return { fetcher, state };
  };

  /**
   * Retires every earlier fetcher, then hands `apply` the fetcher for `source`, which answers for
   * `session`, or null to sign out. A client that had earlier fetchers first gets the answers they
   * owe it: one that lands after the client gets a new fetcher is ignored, and when the client
   * stopped its connection to wait for that answer, it never restarts the connection. A `fresh`
   * client is owed none and takes the fetcher at once, before its socket opens.
   */
  const install = (
    source: AuthTokenSource | null,
    session: Option.Option<string>,
    apply: (fetcher: AuthTokenFetcher | null, answered: (accepted: boolean) => void) => void,
    fresh = false,
  ): Promise<void> => {
    retire();
    const { signal } = generation;
    const made = source === null ? null : fetcherFor(source, session, signal);
    const owed = [...fetching];
    const previous = installing;

    installs += 1;

    const installed = (async () => {
      if (!fresh) {
        await previous;
        await Promise.allSettled(owed);
        await nextTask();
      }

      if (signal.aborted) return;
      apply(made?.fetcher ?? null, (accepted) => made?.state.answer(accepted));
      // The client takes its token from this fetcher from now on, and from the last one until now.
      newest = made?.state ?? null;
    })().finally(() => {
      installs -= 1;
    });

    installing = installed.catch(() => undefined);

    return installed;
  };

  return {
    install,
    retire,
    moment: (): FetcherMoment => ({
      state: newest,
      held: newest === null ? Option.some(null) : newest.held,
      version: newest?.version ?? 0,
      busy: installs > 0 || (newest !== null && (newest.fetching > 0 || !newest.answered)),
    }),
    authenticated: async (): Promise<Authentication> => {
      await installing;

      return newest === null ? "none" : newest.settled;
    },
  };
};

/**
 * `subscribe` over a client whose fetchers are `fetchers`. Each result or failure answers the
 * token held since the last result, or since the query started, when the client held only that
 * one; otherwise it is unsettled, since the client runs the query again under each token it takes.
 */
const heldSubscribe =
  (
    fetchers: ReturnType<typeof clientTokenFetchers>,
    subscribe: (
      path: FunctionPath,
      args: WireArgs,
      onValue: (value: Value) => void,
      onError: (error: Error) => void,
    ) => Unsubscribe,
  ): ClientAdapter["subscribe"] =>
  (path, args, onValue, onError, attached) => {
    let since = fetchers.moment();

    const settle = (): void => {
      const now = fetchers.moment();

      attached(sentOver(since, now));
      since = now;
    };

    return subscribe(
      path,
      args,
      (value) => {
        settle();
        onValue(value);
      },
      (error) => {
        settle();
        onError(error);
      },
    );
  };

/**
 * `call` over a client whose fetchers are `fetchers`: once answered, a call carried the token held
 * as it went out when the client held only that one meanwhile, and is unsettled otherwise.
 */
const heldCall =
  (
    fetchers: ReturnType<typeof clientTokenFetchers>,
    call: (
      kind: FunctionKind,
      path: FunctionPath,
      args: WireArgs,
      signal: AbortSignal,
    ) => Promise<Value>,
  ): ClientAdapter["call"] =>
  (kind, path, args, signal, attached) => {
    const start = fetchers.moment();

    const settle = (): void => {
      attached(sentOver(start, fetchers.moment()));
    };

    return call(kind, path, args, signal).finally(settle);
  };

const connectionOf = (state: ClientConnectionState): ConnectionState => ({
  connected: state.isWebSocketConnected,
  pendingMutations: state.inflightMutations,
  waitingSince: state.timeOfOldestInflightRequest?.getTime() ?? null,
});

/** What follows the connection across its clients: a live query, or a listener to its state. */
interface Follower {
  readonly attach: (client: ConvexClient) => Unsubscribe;
  detach: Unsubscribe;
}

/**
 * Adapts the WebSocket client `open` opens. A Convex client keeps every mutation and action it has
 * no answer for and sends it after a reconnect as whoever is signed in by then, and it has no way
 * to take one back. So a client serves one person's session: when that ends, or calls of a
 * signed-out connection still wait, the client closes with the calls it holds, each of which fails,
 * and a new one takes over what follows the connection. A signed-out client without such calls
 * becomes the next session's, so a sign-in needs no second connection.
 */
const webSocketAdapter = (open: () => ConvexClient): ClientAdapter => {
  const fetchers = clientTokenFetchers();
  let client = open();
  /** The session the calls in `client` were made in. */
  let session = Option.none<string>();
  let closed = false;
  /** Fails each mutation and action `client` holds, until its answer comes. */
  const unanswered = new Set<(cause: Error) => void>();
  const followers = new Set<Follower>();

  const follow = (attach: Follower["attach"]): Unsubscribe => {
    const follower: Follower = { attach, detach: attach(client) };

    followers.add(follower);

    return () => {
      followers.delete(follower);
      follower.detach();
    };
  };

  /**
   * Goes on with a new client, which needs its auth in the same task: its socket can't open before,
   * so nothing goes out without the token. The old client closes a task later. By then it has had
   * the answer of each token fetch it waited for; closed between that answer and taking it, it
   * throws. Until then it still has its own session's token, or none.
   */
  const replaceClient = (): void => {
    const old = client;

    void nextTask().then(() => old.close());
    client = open();

    for (const follower of followers) {
      follower.detach();
      follower.detach = follower.attach(client);
    }

    for (const fail of unanswered) fail(sessionEnded());
    unanswered.clear();
  };

  /** Runs a mutation or action on `client`, which settles none of its calls once closed. */
  const change = (
    kind: Exclude<FunctionKind, "query">,
    path: FunctionPath,
    args: WireArgs,
  ): Promise<Value> =>
    new Promise((resolve, reject) => {
      unanswered.add(reject);
      callByKind(client, kind, path, args)
        .finally(() => unanswered.delete(reject))
        .then(resolve, reject);
    });

  const subscribe = heldSubscribe(fetchers, (path, args, onValue, onError) =>
    follow((to) =>
      to.onUpdate(reference("query", path), args, onValue, (error) => {
        onError(toError(error));
      }),
    ),
  );

  return {
    call: heldCall(fetchers, (kind, path, args, signal) =>
      kind === "query" ? queryOnce(subscribe, path, args, signal) : change(kind, path, args),
    ),
    subscribe,
    setAuth: (source, next) => {
      if (closed) return Promise.resolve();

      const fresh = !sameSession(session, next) && (Option.isSome(session) || unanswered.size > 0);

      if (fresh) replaceClient();
      session = next;

      return fetchers.install(
        source,
        next,
        (fetcher, answered) => {
          client.setAuth(fetcher ?? signedOut, answered);
        },
        fresh,
      );
    },
    authenticated: fetchers.authenticated,
    connection: (listener) =>
      follow((to) => {
        listener(connectionOf(to.connectionState()));

        return to.subscribeToConnectionState((state) => {
          listener(connectionOf(state));
        });
      }),
    close: () => {
      closed = true;
      fetchers.retire();

      return client.close();
    },
  };
};

/** How often an HTTP subscription reads its query again. */
const HTTP_POLL_INTERVAL = Duration.seconds(1);

/**
 * Adapts the fetch-based client. It has no subscriptions, so `subscribe` polls. Each request reads the token as it leaves and sends it once: a refusal is the
 * session's to judge (D51), never a reason to send the request again. Mutations leave one at a
 * time in the order they were called, as the client's own queue keeps them, but the token each
 * carries is read as it leaves rather than when it was queued. A mutation or action whose session
 * ended before it leaves fails instead.
 */
const httpAdapter = (client: ConvexHttpClient): ClientAdapter => {
  let source: AuthTokenSource | null = null;
  let session = Option.none<string>();
  let mutations: Promise<unknown> = Promise.resolve();

  // The client reads its token synchronously as a request starts, so the token set here is the
  // one on the wire.
  const send = async (
    kind: FunctionKind,
    path: FunctionPath,
    args: WireArgs,
    madeIn: Option.Option<string>,
    attached: Attached,
  ): Promise<Value> => {
    const issued = source === null ? null : await source(Option.none());

    // The source may answer for the next session before `setAuth` names it.
    const sentIn = issued === null ? session : issued.session;

    if (kind !== "query" && !sameSession(madeIn, sentIn)) throw endedUnsent();

    if (issued === null) client.clearAuth();
    else client.setAuth(issued.token);
    attached(SentWith.Token({ issued: Option.fromNullishOr(issued) }));

    if (kind === "query") return client.query(reference("query", path), args);

    if (kind === "action") return client.action(reference("action", path), args);

    return client.mutation(reference("mutation", path), args, { skipQueue: true });
  };

  const call = (
    kind: FunctionKind,
    path: FunctionPath,
    args: WireArgs,
    _signal: AbortSignal,
    attached: Attached,
  ): Promise<Value> => {
    const madeIn = session;

    if (kind !== "mutation") return send(kind, path, args, madeIn, attached);
    const turn = mutations.then(() => send(kind, path, args, madeIn, attached));

    mutations = turn.catch(() => undefined);

    return turn;
  };

  const subscribe = (
    path: FunctionPath,
    args: WireArgs,
    onValue: (value: Value) => void,
    onError: (error: Error) => void,
    attached: Attached,
  ): Unsubscribe => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async (): Promise<void> => {
      try {
        const value = await call("query", path, args, new AbortController().signal, attached);

        if (stopped) return;
        onValue(value);
        timer = setTimeout(() => void poll(), Duration.toMillis(HTTP_POLL_INTERVAL));
      } catch (cause) {
        if (!stopped) onError(toError(cause));
      }
    };

    void poll();

    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  };

  return {
    call,
    subscribe,
    setAuth: (nextSource, next) => {
      source = nextSource;
      session = next;

      return Promise.resolve();
    },
    authenticated: () => Promise.resolve("none" as const),
    connection: () => () => undefined,
    close: () => Promise.resolve(),
  };
};

/**
 * The transport over the adapter `acquire` opens, closed with the layer's scope. Closing stops
 * the adapter's token refreshes, so a closed connection never asks its token source again.
 */
const layerFromAdapter = <E>(
  acquire: Effect.Effect<ClientAdapter, E>,
): Layer.Layer<ConvexTransport, E> =>
  Layer.effect(
    ConvexTransport,
    Effect.acquireRelease(acquire, (adapter) => Effect.promise(() => adapter.close())).pipe(
      Effect.flatMap(make),
    ),
  );

const openAdapter = (open: () => ClientAdapter): Effect.Effect<ClientAdapter, TransportError> =>
  Effect.try({
    try: open,
    catch: (cause) =>
      new TransportError({
        operation: "ConvexTransport.open",
        message: "Transport failed to open: the Convex URL is not valid",
        cause,
      }),
  });

/** A WebSocket connection to `url`: pushed subscriptions and automatic token refresh. */
export const layerWebSocket = (url: string): Layer.Layer<ConvexTransport, TransportError> =>
  layerFromAdapter(
    openAdapter(() =>
      webSocketAdapter(
        () => new ConvexClient(url, { logger: false, unsavedChangesWarning: false }),
      ),
    ),
  );

/** One-shot HTTP calls to `url`; subscriptions poll. Suits short-lived processes such as the CLI. */
export const layerHttp = (url: string): Layer.Layer<ConvexTransport, TransportError> =>
  layerFromAdapter(openAdapter(() => httpAdapter(new ConvexHttpClient(url, { logger: false }))));
