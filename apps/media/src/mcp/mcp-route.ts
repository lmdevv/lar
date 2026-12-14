/**
 * `/mcp` (ADR 0030): an agent runs the commands its API key or OAuth grant allows as MCP tools
 * over Streamable HTTP. It answers `POST` and `DELETE`; `GET` is 405, as it
 * offers no stream of its own. It serves the household's address, and the guest address (and
 * Tailscale Funnel) only while an admin lets agents in from the internet, and there only to keys
 * switched to it. Every request passes these checks in order, and the first that fails answers:
 *
 * 1. At the guest door, the answer to a path that does not exist, unless agents from the internet
 *    are on (`InternetAgents`) and the request line writes the path as `/mcp` exactly. The route
 *    decides on every spelling the router reads as `/mcp` (`/%6Dcp`, `/MCP`, `/mcp/`, `//mcp`,
 *    `/mcp;x`), and `shutDoor`, which the server runs ahead of every other middleware, answers the
 *    one spelling while the setting is off, before CORS or the body cap. Caddy passes on to `/mcp`
 *    only the guest door's `POST` and `DELETE` at that spelling and answers each 404 of it as its
 *    own bare 404, so the door looks shut.
 * 2. With a browser's `Origin` other than the household address's (`LAR_BASE_URL`), 403.
 * 3. Without a Lar API key or MCP access token, 401. The household challenge includes
 *    the protected resource metadata URL for OAuth clients.
 * 4. The key's entry at this door, kept by the door and the key's SHA-256, is opened when it is not
 *    live: the key is redeemed into a core session with a pass naming the door, which answers 429
 *    while the client's address has failed too many sign-ins (`SignInBudget`), 401 when the core
 *    refuses the key, and 503 when the core does not answer. At the guest door the core refuses a
 *    key unless its owner switched it to the internet and the admin's setting is on.
 * 5. At the guest door, 429 past one person's request budget (`PERSON_BUDGET`) or while
 *    `PERSON_CONCURRENCY` of their requests run.
 * 6. The core is asked whether the entry's session still holds, and at the guest door whether the
 *    key may still be used from the internet. When not, the entry is dropped and opened once more,
 *    so a revoked or expired key, or one switched off, answers 401, never a stale list.
 * 7. The MCP server for the manual key or OAuth grant runs tools as this request's live core
 *    session. A call that runs past `CALL_TIMEOUT` answers a failed result with the code `timeout`.
 *
 * Every 401 is the same answer, whatever was wrong with the key.
 */
import { createHash } from "node:crypto";

import * as McpTools from "@lar-media/tools/mcp";
import type { Session } from "@lar-media/tools/command";
import type { Caller, Runner } from "@lar-media/tools/tools";
import { sessionRunner, ToolFailure } from "@lar-media/tools/tools";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
} from "effect";
import type { Scope } from "effect";
import { McpServer } from "effect/ai";
import {
  HttpEffect,
  HttpRouter,
  HttpServer,
  HttpServerError,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import {
  canonicalMcpResource,
  OAUTH_ACCESS_TOKEN_PATTERN,
  OAUTH_AUTH_SERVER_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_PROTECTED_RESOURCE_MCP_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_TOKEN_PATH,
} from "@lar-media/contracts/mcp-oauth";

import { doorOf } from "../http/doors.ts";
import type { Door } from "../http/doors.ts";
import { clientAddress, makeLimiter, retryAfter, SignInBudget } from "../http/rate-limit.ts";
import { Passes } from "../http/sign-in-passes.ts";
import * as MediaConfig from "../media-config.ts";
import { RELEASE } from "../release.ts";
import { InternetAgents } from "./internet-agents.ts";
import * as KeyEntries from "./key-entries.ts";
import * as KeySession from "./key-session.ts";

/** Where the route is. */
export const MCP_PATH = "/mcp";

/**
 * The most live entries, one for each key at each door it is used at. A household holds a few
 * people with a few keys each; past this, a newly redeemed key closes the least recently used
 * entry, whose next request redeems its key again. A key the core refuses closes none.
 */
export const ENTRIES_MAX = 32;

/**
 * The most live entries of one person's keys. Past this, a newly redeemed key of theirs closes
 * their own least recently used entry, so one person's keys never close everyone else's.
 */
export const ENTRIES_PER_PERSON = 8;

/**
 * One person's requests at the guest door, across their keys: a burst, then a steady rate. An agent
 * sends a few requests per tool call; this lets one run many calls in a row, and stops a stolen key
 * from keeping the core and the media service busy for the household.
 */
export const PERSON_BUDGET = { burst: 120, perSecond: 2 } as const;

/** How many of one person's requests the guest door runs at once, across their keys. */
export const PERSON_CONCURRENCY = 8;

/**
 * How long an entry stays open after its last request, to within a quarter of it. An agent waits
 * minutes between turns; an hour keeps its MCP session across them, and a key nobody uses ends its
 * core session within the hour.
 */
const KEY_IDLE = Duration.hours(1);

/**
 * The most live MCP sessions one key's server keeps. Each agent run opens one and many never end
 * theirs, so past this the least recently used is ended, and its client gets 404 and opens another.
 * With `ENTRIES_MAX`, the server holds at most 512 sessions.
 */
export const SESSIONS_PER_KEY = 16;

/**
 * How long a stop waits for the entries to end their core sessions: a stop has 5 s
 * (`shutdown-deadline.ts`), and the HTTP server takes the first 3. The sign-outs run at once, on
 * fibers of their own, so a core that never answers one holds the stop no longer than this. A
 * session the stop did not wait for expires on the core in 30 days, or with its key.
 */
const CLOSING = Duration.seconds(2);

/**
 * How long one tool call may run before it answers a failed result with the code `timeout`: the
 * longest a call to the core may legitimately run, Convex's 10-minute limit on an action (a query
 * or mutation stops at 1 s). Neither the SDK nor `lar` bounds a call. Of the media service's
 * commands, the diagnostics, folder, and metadata reads answer in seconds and an import's requests
 * to its source stop at 30 s each; a restore has no bound of its own and is stopped with its call.
 * The call's request is cancelled, so a call to the media service stops there too, and a
 * request held only by a hung call lets its entry go.
 */
const CALL_TIMEOUT = Duration.minutes(10);

const SESSION_ID_HEADER = "mcp-session-id";

/** A bearer token, after the scheme's name in any case (RFC 9110). */
const BEARER = /^Bearer (.*)$/iu;

/**
 * An API key's shape, as the core issues keys and only takes them: `mk_<row id>.<secret>`, its
 * prefix and row id in lowercase. The bound keeps a long header from being hashed and sent on.
 */
const API_KEY = /^mk_[a-z0-9]{1,64}\.[\w-]{20,128}$/u;

/** The client's address failed too many redemptions; it may try again in `retryAfterSeconds`. */
class RedemptionsLimited extends Schema.TaggedError<
  RedemptionsLimited,
  { readonly brand: unique symbol }
>()("RedemptionsLimited", {
  retryAfterSeconds: Schema.Finite,
}) {}

/** One person's requests at the guest door are past `PERSON_BUDGET` or `PERSON_CONCURRENCY`. */
class PersonLimited extends Schema.TaggedError<PersonLimited, { readonly brand: unique symbol }>()(
  "PersonLimited",
  {
    retryAfterSeconds: Schema.Finite,
  },
) {}

type OpenError = KeySession.KeyRefused | KeySession.CoreUnavailable | RedemptionsLimited;

/** The MCP server owns transport sessions. Each request supplies its own authenticated runner. */
interface Entry {
  readonly userId: string;
  /** The key's MCP server, answering the request in context. */
  readonly serve: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    HttpServerError.HttpServerError,
    HttpServerRequest.HttpServerRequest | Scope.Scope
  >;
  /** The server's live MCP session ids, least recently used first. */
  readonly sessions: Set<string>;
  readonly scope: Scope.Scope;
}

const refusal = (
  status: number,
  code: string,
  message: string,
  headers: Readonly<Record<string, string>> = {},
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    { code, message },
    { status, headers: { "cache-control": "no-store", ...headers } },
  );

const unauthenticated = (door: Door) =>
  refusal(
    401,
    "unauthenticated",
    door.kind === "household"
      ? "Sign in with Lar or send a Lar API key as the bearer token"
      : "Send a working Lar API key as the bearer token",
    {
      "www-authenticate":
        door.kind === "household"
          ? `Bearer resource_metadata="${door.baseUrl}${OAUTH_PROTECTED_RESOURCE_MCP_PATH}"`
          : "Bearer",
    },
  );

const methodNotAllowed = () =>
  HttpServerResponse.empty({ status: 405, headers: { allow: "POST, DELETE" } });

/** A parsed bearer token in either an API key's shape (`mk_...`) or an OAuth access token's (`moa_...`). */
type BearerCredential =
  | { readonly kind: "apiKey"; readonly token: Redacted.Redacted }
  | { readonly kind: "oauth"; readonly token: Redacted.Redacted };

/** The credential in `authorization`, when it holds a bearer token in a recognized Lar shape. */
const credentialOf = (authorization: string | undefined): Option.Option<BearerCredential> =>
  Option.fromNullishOr(BEARER.exec(authorization ?? "")?.[1]).pipe(
    Option.flatMap((token): Option.Option<BearerCredential> => {
      if (API_KEY.test(token)) return Option.some({ kind: "apiKey", token: Redacted.make(token) });

      if (OAUTH_ACCESS_TOKEN_PATTERN.test(token)) {
        return Option.some({ kind: "oauth", token: Redacted.make(token) });
      }

      return Option.none();
    }),
  );

/**
 * Runs every call as `session`, as `sessionRunner` does, answering a call that runs past `timeout`
 * as failed with the code `timeout`.
 */
const timedRunner = (session: Session, timeout: Duration.Duration): Runner => {
  const runner = sessionRunner(session);

  const timedOut = new ToolFailure({
    code: "timeout",
    message: `The command did not answer within ${String(Duration.toSeconds(timeout))} s; a change it makes may still have happened`,
  });

  return {
    run: (call) =>
      runner
        .run(call)
        .pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail(timedOut) })),
  };
};

class RequestRunner extends Context.Service<RequestRunner, Runner>()(
  "@lar-media/server/Mcp/RequestRunner",
) {}

/** A grant can outlive many access tokens. Never bind its tools to the first token's session. */
const requestRunner: Runner = {
  run: (call) =>
    Effect.flatMap(Effect.serviceOption(RequestRunner), (runner) =>
      Option.isSome(runner)
        ? runner.value.run(call)
        : Effect.die(new Error("MCP tool called outside an authenticated request")),
    ),
};

const digestOf = (key: Redacted.Redacted): string =>
  createHash("sha256").update(Redacted.value(key)).digest("hex");

/**
 * This server's own URL, where the tools send `media.*` commands: the address it listens on, with
 * loopback for a wildcard.
 */
const ownUrl = (server: HttpServer.HttpServer["Service"]): string => {
  const url = new URL(HttpServer.formatAddress(server.address));

  if (url.hostname === "0.0.0.0") url.hostname = "127.0.0.1";

  if (url.hostname === "[::]") url.hostname = "[::1]";

  return url.origin;
};

/**
 * Notes what a served request did to the key's MCP sessions, and names the session to end when a
 * new one took the key past `SESSIONS_PER_KEY`.
 */
const keepSessions = (
  sessions: Set<string>,
  request: HttpServerRequest.HttpServerRequest,
  response: HttpServerResponse.HttpServerResponse,
): Option.Option<string> => {
  const sent = request.headers[SESSION_ID_HEADER];

  if (sent !== undefined) {
    const ended = response.status === 404 || (request.method === "DELETE" && response.status < 300);

    if (sessions.delete(sent) && !ended) sessions.add(sent);

    return Option.none();
  }

  const opened = response.headers[SESSION_ID_HEADER];

  if (opened === undefined || response.status >= 300) return Option.none();
  sessions.add(opened);

  if (sessions.size <= SESSIONS_PER_KEY) return Option.none();
  const [oldest] = sessions;

  if (oldest === undefined) return Option.none();
  sessions.delete(oldest);

  return Option.some(oldest);
};

/** The `DELETE` that ends MCP session `id`, as its client would send it. */
const endingRequest = (id: string): HttpServerRequest.HttpServerRequest =>
  HttpServerRequest.fromWeb(
    new Request(`http://media.invalid${MCP_PATH}`, {
      method: "DELETE",
      headers: { [SESSION_ID_HEADER]: id },
    }),
  );

/** The request line's path as the client wrote it, before any decoding, its query aside. */
const writtenPath = (request: HttpServerRequest.HttpServerRequest): string =>
  request.url.split("?", 1)[0] ?? request.url;

/** The router's own answer to a path it has no route for. */
const notFound = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.fail(
    new HttpServerError.HttpServerError({ reason: new HttpServerError.RouteNotFound({ request }) }),
  );

/** OAuth paths that are never served at the guest door. */
const GUEST_SHUT_OAUTH_PATHS: ReadonlySet<string> = new Set([
  OAUTH_PROTECTED_RESOURCE_MCP_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_AUTH_SERVER_METADATA_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_TOKEN_PATH,
  OAUTH_REVOKE_PATH,
]);

/**
 * Step 1's early half, as a global middleware: while agents from the internet are off, `/mcp` at
 * the guest door, at the one spelling Caddy passes on, answers as a path that does not exist to
 * every method and body. Every OAuth discovery and protocol path answers as missing at the guest
 * door unconditionally, so the guest door never exposes household sign-in or private addresses.
 * The server adds it before every other middleware (`HttpServer.serve`), so it answers before CORS
 * answers a preflight or the body cap a chunked or oversized body, and the shut door answers one
 * way. The route checks every other spelling itself.
 */
export const shutDoor: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | MediaConfig.Service
  | InternetAgents
  | HttpRouter.Request<"GlobalError", HttpServerError.HttpServerError>
> = HttpRouter.middleware(
  Effect.gen(function* () {
    const config = yield* MediaConfig.Service;
    const agents = yield* InternetAgents;

    return (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        if (doorOf(request.headers["host"], config).kind !== "guest") return yield* httpEffect;

        const path = writtenPath(request);

        if (GUEST_SHUT_OAUTH_PATHS.has(path)) return yield* notFound(request);

        return path === MCP_PATH && !(yield* agents.allowed)
          ? yield* notFound(request)
          : yield* httpEffect;
      });
  }),
  { global: true },
);

/** Options for the route: where the core is, and how long one tool call may run. */
export interface Options {
  readonly coreUrl: string;
  /** `CALL_TIMEOUT` when left out or undefined. */
  readonly callTimeout?: Duration.Duration | undefined;
}

/** Adds `/mcp` (every method) to the router. */
export const layer = (
  options: Options,
): Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpServer.HttpServer
  | InternetAgents
  | MediaConfig.Service
  | Passes
  | SignInBudget
  | HttpRouter.Request<"Error", HttpServerError.HttpServerError>
> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const config = yield* MediaConfig.Service;
      const server = yield* HttpServer.HttpServer;
      const ownOrigin = new URL(config.mediaBaseUrl).origin;
      const budget = yield* SignInBudget;
      const agents = yield* InternetAgents;
      const callTimeout = options.callTimeout ?? CALL_TIMEOUT;
      const personBudgets = makeLimiter();
      // How many of each person's requests run at the guest door now.
      const running = new Map<string, number>();
      // Until when, in epoch milliseconds, each person step 5 last refused stays refused.
      const limitedUntil = new Map<string, number>();

      const redeemOptions: KeySession.Options = {
        coreUrl: options.coreUrl,
        mediaUrl: ownUrl(server),
        passes: yield* Passes,
      };

      const limits = {
        capacity: ENTRIES_MAX,
        group: {
          capacity: ENTRIES_PER_PERSON,
          of: (entry: { readonly userId: string }) => entry.userId,
        },
        idle: KEY_IDLE,
        closing: CLOSING,
      };

      const credentials = yield* KeyEntries.make<KeySession.KeySession, OpenError>(limits);
      const servers = yield* KeyEntries.make<Entry, never>(limits);

      /**
       * The key's MCP server, built afresh. Building a layer reuses what the build in context
       * already built, which would hand this server the service's own router, so it builds with
       * a memo map of its own.
       */
      const serverOf = (caller: Caller) =>
        HttpRouter.toHttpEffect(
          McpTools.layer(caller, requestRunner).pipe(
            Layer.provide(
              McpServer.layerHttp({
                name: "lar",
                version: RELEASE,
                path: MCP_PATH,
                protocols: McpTools.protocols,
                instructions: McpTools.instructions,
                allowedOrigins: [ownOrigin],
                allowSessionTermination: true,
              }),
            ),
          ),
        ).pipe(
          Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
          // The options above are fixed, so a refusal of them is a bug here.
          Effect.orDie,
        );

      /**
       * Whether `userId` has room at the guest door: step 5 is not refusing them, and an entry
       * opened for them now would close none of their own.
       */
      const roomFor = (userId: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const until = limitedUntil.get(userId);

          if (until !== undefined && until <= now) limitedUntil.delete(userId);

          return (
            (until === undefined || until <= now) &&
            (yield* credentials.groupSize(userId)) < ENTRIES_PER_PERSON
          );
        });

      /**
       * Opens the key's entry at `door` in the entry's scope. A redemption costs the client's
       * address one try of its sign-in budget at that door when the core refuses the key, and at
       * the guest door also when the key's person has no room (`roomFor`), so one past their
       * budget, or cycling more keys than they may hold open, cannot redeem keys for free.
       */
      const open = (credential: BearerCredential, address: string, door: Door) =>
        Effect.gen(function* () {
          const admission = budget.take(
            "signIn",
            door.kind,
            address,
            yield* Clock.currentTimeMillis,
          );

          if (!admission.admitted) {
            return yield* new RedemptionsLimited({
              retryAfterSeconds: admission.retryAfterSeconds,
            });
          }

          const giveBack = Effect.sync(() => budget.giveBack("signIn", door.kind, address));

          const keyCredential: KeySession.Credential =
            credential.kind === "apiKey"
              ? { kind: "apiKey", key: credential.token }
              : {
                  kind: "oauth",
                  token: credential.token,
                  resource: canonicalMcpResource(door.baseUrl),
                };

          const session = yield* KeySession.redeem(
            redeemOptions,
            keyCredential,
            address,
            door.kind,
          ).pipe(
            Effect.tapError((error) =>
              Predicate.isTagged(error, "KeyRefused") ? Effect.void : giveBack,
            ),
            Effect.onInterrupt(() => giveBack),
          );

          if (door.kind === "household" || (yield* roomFor(session.userId))) yield* giveBack;

          return session;
        });

      const openServer = (userId: string, caller: Caller) =>
        Effect.gen(function* () {
          return {
            userId,
            serve: yield* serverOf(caller),
            sessions: new Set<string>(),
            scope: yield* Effect.scope,
          };
        });

      const endSession = (entry: Entry, id: string) =>
        entry.serve.pipe(
          Effect.provideService(HttpServerRequest.HttpServerRequest, endingRequest(id)),
          Effect.scoped,
          Effect.ignore,
        );

      /** The entry's server answers the request, noting the MCP sessions it opens and ends. */
      const serveWith = (entry: Entry) =>
        Effect.gen(function* () {
          const response = yield* entry.serve.pipe(
            Effect.catchReason("HttpServerError", "RouteNotFound", () =>
              Effect.succeed(methodNotAllowed()),
            ),
            Effect.catchTag("HttpServerError", HttpServerRespondable.toResponse),
          );

          // Effect's server names a new session in a header it adds just before sending; this
          // runs after it.
          yield* HttpEffect.appendPreResponseHandler((request, sent) =>
            Option.match(keepSessions(entry.sessions, request, sent), {
              onNone: () => Effect.succeed(sent),
              onSome: (oldest) =>
                Effect.as(Effect.forkIn(endSession(entry, oldest), entry.scope), sent),
            }),
          );

          return response;
        });

      /**
       * Step 5: holds one of `userId`'s guest-door requests until the caller's scope closes, or
       * fails while they have too many running or have spent their budget.
       */
      const admitPerson = (userId: string) =>
        Effect.gen(function* () {
          const held = running.get(userId) ?? 0;
          const now = yield* Clock.currentTimeMillis;

          const wait =
            held >= PERSON_CONCURRENCY
              ? Option.some(1)
              : personBudgets([[userId, PERSON_BUDGET]], now);

          if (Option.isSome(wait)) {
            limitedUntil.set(userId, now + wait.value * 1000);

            return yield* new PersonLimited({ retryAfterSeconds: wait.value });
          }

          running.set(userId, held + 1);

          return yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              const left = (running.get(userId) ?? 1) - 1;

              if (left === 0) running.delete(userId);
              else running.set(userId, left);
            }),
          );
        });

      /** Steps 4 to 7 for a recognized bearer credential at `door`. */
      const answer = (
        door: Door,
        credential: BearerCredential,
        address: string,
        again: boolean,
      ): Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        OpenError | PersonLimited,
        HttpServerRequest.HttpServerRequest | Scope.Scope
      > =>
        Effect.gen(function* () {
          const digest = `${door.kind}:${credential.kind}:${digestOf(credential.token)}`;
          const key = yield* credentials.use(digest, open(credential, address, door));

          if (door.kind === "guest" && again) yield* admitPerson(key.userId);

          if (yield* key.holds) {
            const entry = yield* servers.use(key.serverId, openServer(key.userId, key.caller));

            return yield* serveWith(entry).pipe(
              Effect.provideService(RequestRunner, timedRunner(key.session, callTimeout)),
            );
          }

          yield* credentials.drop(digest, key);
          yield* Effect.logInfo("Mcp.session_ended");

          return again ? yield* answer(door, credential, address, false) : unauthenticated(door);
        });

      const handle = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const door = doorOf(request.headers["host"], config);

        // Step 1: the guest door serves one spelling of the path, and only while the setting is on.
        if (
          door.kind === "guest" &&
          (writtenPath(request) !== MCP_PATH || !(yield* agents.allowed))
        ) {
          return yield* notFound(request);
        }

        const origin = request.headers["origin"];

        if (origin !== undefined && origin !== ownOrigin) {
          return refusal(
            403,
            "forbidden",
            "Only the household's own address may call /mcp from a browser",
          );
        }

        const credential = credentialOf(request.headers["authorization"]);

        if (
          Option.isNone(credential) ||
          (door.kind === "guest" && credential.value.kind === "oauth")
        )
          return unauthenticated(door);

        const address = clientAddress(request.remoteAddress, request.headers["x-forwarded-for"]);

        return yield* answer(door, credential.value, address, true).pipe(
          Effect.catchTags({
            KeyRefused: () => Effect.as(Effect.logInfo("Mcp.key_refused"), unauthenticated(door)),
            CoreUnavailable: ({ reason }) =>
              Effect.as(
                Effect.logWarning("Mcp.core_unavailable").pipe(Effect.annotateLogs({ reason })),
                retryAfter(
                  refusal(503, "unavailable", "The media service could not reach the core"),
                  5,
                ),
              ),
            PersonLimited: ({ retryAfterSeconds }) =>
              Effect.succeed(
                retryAfter(
                  refusal(
                    429,
                    "rate_limited",
                    `Too many requests with this person's keys; try again in ${String(retryAfterSeconds)} seconds`,
                  ),
                  retryAfterSeconds,
                ),
              ),
            RedemptionsLimited: ({ retryAfterSeconds }) =>
              Effect.succeed(
                retryAfter(
                  refusal(
                    429,
                    "rate_limited",
                    `Too many sign-in attempts from this address; try again in ${String(retryAfterSeconds)} seconds`,
                  ),
                  retryAfterSeconds,
                ),
              ),
          }),
        );
      }).pipe(Effect.withSpan("Mcp.request"));

      yield* router.add("*", MCP_PATH, handle);
    }),
  );
