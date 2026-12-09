/**
 * `/mcp` (ADR 0030): the commands an API key may run, as MCP tools over Streamable HTTP, for an
 * agent that reaches the household's address with the key as its bearer token. It answers `POST`
 * and `DELETE`; `GET` is 405, as it offers no stream of its own. Every request that reaches the
 * media service passes these checks in order, and the first that fails answers (on the guest
 * address and through Funnel, Caddy answers 404 before any of them):
 *
 * 1. At the guest door, 404: `/mcp` is the household's alone.
 * 2. With a browser's `Origin` other than the household address's (`LAR_BASE_URL`), 403.
 * 3. Without a bearer token in an API key's shape, `mk_<row id>.<secret>` in lowercase as the core
 *    issues it, 401.
 * 4. The key's entry, kept by the key's SHA-256, is opened when it is not live: the key is
 *    redeemed into a core session, which answers 429 while the client's address has failed too
 *    many redemptions, 401 when the core refuses the key, and 503 when the core does not answer.
 * 5. The core is asked whether the entry's session still holds. When it ended, the entry is
 *    dropped and opened once more, so a revoked or expired key answers 401, never a stale list.
 * 6. The key's own MCP server answers the request; a tool call that runs past `CALL_TIMEOUT`
 *    answers a failed result with the code `timeout`.
 *
 * Every 401 is the same answer, whatever was wrong with the key.
 */
import { createHash } from "node:crypto";

import * as McpTools from "@lar-media/tools/mcp";
import type { Session } from "@lar-media/tools/command";
import type { Runner } from "@lar-media/tools/tools";
import { sessionRunner, ToolFailure } from "@lar-media/tools/tools";
import { Clock, Duration, Effect, Layer, Option, Predicate, Redacted, Schema } from "effect";
import type { Scope } from "effect";
import { McpServer } from "effect/ai";
import {
  HttpEffect,
  HttpRouter,
  HttpServer,
  type HttpServerError,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import { doorOf } from "../http/doors.ts";
import { clientAddress, makeRefundedDoors, retryAfter } from "../http/rate-limit.ts";
import { Passes } from "../http/sign-in-passes.ts";
import * as MediaConfig from "../media-config.ts";
import { RELEASE } from "../release.ts";
import * as KeyEntries from "./key-entries.ts";
import * as KeySession from "./key-session.ts";

/** Where the route is. */
export const MCP_PATH = "/mcp";

/**
 * The most keys with a live entry. A household holds a few people with a few keys each; past this,
 * a newly redeemed key closes the least recently used entry, whose next request redeems its key
 * again. A key the core refuses closes none.
 */
export const KEYS_MAX = 32;

/**
 * How long an entry stays open after its last request, to within a quarter of it. An agent waits
 * minutes between turns; an hour keeps its MCP session across them, and a key nobody uses ends its
 * core session within the hour.
 */
const KEY_IDLE = Duration.hours(1);

/**
 * The most live MCP sessions one key's server keeps. Each agent run opens one and many never end
 * theirs, so past this the least recently used is ended, and its client gets 404 and opens another.
 * With `KEYS_MAX`, the server holds at most 512 sessions.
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

type OpenError = KeySession.KeyRefused | KeySession.CoreUnavailable | RedemptionsLimited;

/**
 * One key's live entry: its core session, its MCP server, and the server's MCP sessions. It lives
 * in its own scope (`key-entries.ts`), which ends the server and the core session together.
 */
interface Entry {
  readonly key: KeySession.KeySession;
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

const unauthenticated = () =>
  refusal(401, "unauthenticated", "Send a working Lar API key as the bearer token", {
    "www-authenticate": "Bearer",
  });

const methodNotAllowed = () =>
  HttpServerResponse.empty({ status: 405, headers: { allow: "POST, DELETE" } });

/** The key in `authorization`, when it holds a bearer token in an API key's shape. */
const keyOf = (authorization: string | undefined): Option.Option<Redacted.Redacted> =>
  Option.fromNullishOr(BEARER.exec(authorization ?? "")?.[1]).pipe(
    Option.filter((token) => API_KEY.test(token)),
    Option.map(Redacted.make),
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
  HttpRouter.HttpRouter | HttpServer.HttpServer | MediaConfig.Service | Passes
> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const config = yield* MediaConfig.Service;
      const server = yield* HttpServer.HttpServer;
      const ownOrigin = new URL(config.mediaBaseUrl).origin;
      const doors = makeRefundedDoors();
      const callTimeout = options.callTimeout ?? CALL_TIMEOUT;

      const redeemOptions: KeySession.Options = {
        coreUrl: options.coreUrl,
        mediaUrl: ownUrl(server),
        passes: yield* Passes,
      };

      const entries = yield* KeyEntries.make<Entry, OpenError>({
        capacity: KEYS_MAX,
        idle: KEY_IDLE,
        closing: CLOSING,
      });

      /**
       * The key's MCP server, built afresh. Building a layer reuses what the build in context
       * already built, which would hand this server the service's own router, so it builds with
       * a memo map of its own.
       */
      const serverOf = (key: KeySession.KeySession) =>
        HttpRouter.toHttpEffect(
          McpTools.layer(key.caller, timedRunner(key.session, callTimeout)).pipe(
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
       * Opens the key's entry in the entry's scope. A redemption costs the client's address one
       * sign-in through its door only when the core refuses the key.
       */
      const open = (key: Redacted.Redacted, address: string) =>
        Effect.gen(function* () {
          const admission = doors.take("signIn", address, yield* Clock.currentTimeMillis);

          if (!admission.admitted) {
            return yield* new RedemptionsLimited({
              retryAfterSeconds: admission.retryAfterSeconds,
            });
          }

          const giveBack = Effect.sync(() => doors.giveBack("signIn", address));

          const session = yield* KeySession.redeem(redeemOptions, key, address).pipe(
            Effect.tap(() => giveBack),
            Effect.tapError((error) =>
              Predicate.isTagged(error, "KeyRefused") ? Effect.void : giveBack,
            ),
            Effect.onInterrupt(() => giveBack),
          );

          return {
            key: session,
            serve: yield* serverOf(session),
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

      /** Steps 4 to 6 for a key in an API key's shape. */
      const answer = (
        key: Redacted.Redacted,
        address: string,
        again: boolean,
      ): Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        OpenError,
        HttpServerRequest.HttpServerRequest | Scope.Scope
      > =>
        Effect.gen(function* () {
          const digest = digestOf(key);
          const entry = yield* entries.use(digest, open(key, address));

          if (yield* entry.key.holds) return yield* serveWith(entry);

          yield* entries.drop(digest, entry);
          yield* Effect.logInfo("Mcp.session_ended");

          return again ? yield* answer(key, address, false) : unauthenticated();
        });

      const handle = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;

        if (doorOf(request.headers["host"], config).kind === "guest") {
          return refusal(404, "not_found", "Not found");
        }

        const origin = request.headers["origin"];

        if (origin !== undefined && origin !== ownOrigin) {
          return refusal(
            403,
            "forbidden",
            "Only the household's own address may call /mcp from a browser",
          );
        }

        const key = keyOf(request.headers["authorization"]);

        if (Option.isNone(key)) return unauthenticated();

        const address = clientAddress(request.remoteAddress, request.headers["x-forwarded-for"]);

        return yield* answer(key.value, address, true).pipe(
          Effect.catchTags({
            KeyRefused: () => Effect.as(Effect.logInfo("Mcp.key_refused"), unauthenticated()),
            CoreUnavailable: ({ reason }) =>
              Effect.as(
                Effect.logWarning("Mcp.core_unavailable").pipe(Effect.annotateLogs({ reason })),
                retryAfter(
                  refusal(503, "unavailable", "The media service could not reach the core"),
                  5,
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
