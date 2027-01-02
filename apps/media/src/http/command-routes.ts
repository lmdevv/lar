import { mediaCommands } from "@lar-media/contracts/media-commands";
import type {
  MediaCommandArgs,
  MediaCommandName,
  MediaCommandResult,
} from "@lar-media/contracts/media-commands";
import { type CommandError, InvalidArgs, Unauthenticated } from "@lar-media/contracts/errors";
import type { CallError } from "@lar-media/sdk/effect";
import { Effect, Match, Option, Redacted, Schema, type SchemaAST, SchemaIssue } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { retryAfter } from "./rate-limit.ts";

/**
 * Implements one media command for an authorized caller. A handler gets no request, so it answers
 * alike at every door and for every client address (`docs/security.md`, "Agents from the internet").
 */
export type CommandHandler<Name extends MediaCommandName> = (
  args: MediaCommandArgs<Name>,
  caller: CoreCallers.Caller,
  bearer: Redacted.Redacted,
) => Effect.Effect<MediaCommandResult<Name>, CallError>;

const failureOf = Match.type<CallError>().pipe(
  Match.tagsExhaustive({
    Unauthenticated: (error) => ({ code: "unauthenticated", status: 401, message: error.message }),
    Forbidden: (error) => ({ code: "forbidden", status: 403, message: error.message }),
    NotFound: (error) => ({ code: "not_found", status: 404, message: error.message }),
    InvalidArgs: (error) => ({ code: "invalid_args", status: 400, message: error.message }),
    Conflict: (error) => ({ code: "conflict", status: 409, message: error.message }),
    Expired: (error) => ({ code: "expired", status: 410, message: error.message }),
    RateLimited: (error) => ({
      code: "rate_limited",
      status: 429,
      message: error.message,
      retryAfterSeconds: error.retryAfterSeconds,
    }),
    Internal: (error) => ({ code: "internal", status: 500, message: error.message }),
    TransportError: () => ({
      code: "internal",
      status: 503,
      message: "The media service could not reach the core",
    }),
    ProtocolError: () => ({
      code: "internal",
      status: 502,
      message: "The core answered with something the media service does not understand",
    }),
  }),
);

/** The `{ code, message }` answer of a failed command or authenticated route. */
export const failureResponse = (error: CallError): HttpServerResponse.HttpServerResponse => {
  const failure = failureOf(error);

  const response = HttpServerResponse.jsonUnsafe(
    { code: failure.code, message: failure.message },
    { status: failure.status, headers: { "cache-control": "no-store" } },
  );

  return "retryAfterSeconds" in failure && failure.retryAfterSeconds !== undefined
    ? retryAfter(response, failure.retryAfterSeconds)
    : response;
};

const BEARER = /^Bearer\s+(\S+)$/iu;

/** The caller's Convex auth token from the `Authorization` header. */
export const bearerOf = (request: HttpServerRequest.HttpServerRequest) => {
  const match = BEARER.exec(request.headers["authorization"] ?? "");
  const token = match?.[1];

  return token === undefined
    ? Effect.fail<CommandError>(
        new Unauthenticated({ message: "Send the session's Convex auth token as a bearer token" }),
      )
    : Effect.succeed(Redacted.make(token));
};

const refuseBody = (status: 411 | 413, message: string) =>
  Option.some(
    HttpServerResponse.jsonUnsafe(
      { code: status === 411 ? "length_required" : "too_large", message },
      { status, headers: { "cache-control": "no-store" } },
    ),
  );

/** Why `request`'s body is refused before it is read, or none when its declared length fits `maxBytes`. */
export const bodyRefusal = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Option.Option<HttpServerResponse.HttpServerResponse> => {
  if (request.headers["transfer-encoding"] !== undefined) {
    return refuseBody(411, "Send the batch with a Content-Length");
  }

  return Number(request.headers["content-length"] ?? "0") <= maxBytes
    ? Option.none()
    : refuseBody(413, "The batch is too large");
};

const issueText = (issue: SchemaIssue.Issue): string =>
  SchemaIssue.makeFormatterDefault()(issue).replaceAll("\n", " ");

/**
 * Reads a request's JSON body as `schema`'s JSON form; `InvalidArgs` says the body is not JSON, or
 * starts with `invalid` and names the schema issue. `options` can refuse fields the schema doesn't
 * name (`onExcessProperty: "error"`), which are otherwise dropped.
 */
export const bodyDecoder = <S extends Schema.Top>(
  schema: S,
  invalid: string,
  options?: SchemaAST.ParseOptions,
) => {
  const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(schema), options);

  return (request: HttpServerRequest.HttpServerRequest) =>
    request.json.pipe(
      Effect.mapError(() => new InvalidArgs({ message: "The body is not JSON" })),
      Effect.flatMap((body) =>
        decode(body).pipe(
          Effect.mapError(
            (error) => new InvalidArgs({ message: `${invalid}: ${issueText(error.issue)}` }),
          ),
        ),
      ),
    );
};

/** Registers `handler` at the route of the media command `name`. */
export const commandRoute = Effect.fnUntraced(function* <Name extends MediaCommandName>(
  name: Name,
  handler: CommandHandler<Name>,
) {
  const router = yield* HttpRouter.HttpRouter;
  const auth = yield* CoreCallers.Service;
  const command = mediaCommands[name];
  const decodeArgs = bodyDecoder(command.args, `Invalid arguments for ${name}`);
  const encodeResult = Schema.encodeEffect(Schema.toCodecJson(command.result));

  const route = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const bearer = yield* bearerOf(request);
    const caller = yield* auth.authorize(bearer, command.scope);

    const args = yield* decodeArgs(request);

    const result = yield* handler(args, caller, bearer);
    const encoded = yield* encodeResult(result).pipe(Effect.orDie);

    return HttpServerResponse.jsonUnsafe(encoded, { headers: { "cache-control": "no-store" } });
  }).pipe(
    Effect.catch((error) => Effect.succeed(failureResponse(error))),
    Effect.withSpan("CommandRoutes.command", { attributes: { command: name } }),
  );

  yield* router.add(command.route.method, command.route.path, route);
});
