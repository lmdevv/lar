/**
 * The sign-in boundary (ADR 0007): every client signs in at `SIGN_IN_PATH`, which resolves the
 * client's address, takes a try from its `signIn` budget (`SignInBudget`, which `/mcp` shares), and
 * relays the sign-in to the core's `auth:signIn` with a pass signed for that one sign-in at the
 * door it came in at. The core refuses a sign-in without a good pass, so none skips the limit.
 *
 * The pass never leaves the server: the client gets back only what `auth:signIn` answered. The
 * body, which holds a password, a key, or a link code, is never logged.
 *
 * At the guest door (`doors.ts`), the public guest address, only guests sign in: every other
 * provider is refused there before a pass is signed, so the core never sees it.
 */
import { ErrorCode } from "@lar-media/contracts/errors";
import {
  PASS_PARAM,
  SIGN_IN_BODY_MAX_BYTES,
  SIGN_IN_PATH,
  signInRefusalStatus,
  signInWaitingCodes,
} from "@lar-media/contracts/sign-in";
import type { SignInProvider } from "@lar-media/contracts/sign-in";
import { Clock, Duration, Effect, Layer, Match, Option, Schema } from "effect";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { clientAddress, retryAfter, SignInBudget } from "./rate-limit.ts";
import { Passes, SignInBody } from "./sign-in-passes.ts";

const decodeBody = Schema.decodeUnknownOption(Schema.fromJsonString(SignInBody));

const utf8 = new TextDecoder("utf-8", { fatal: true });

const textBody = Option.liftThrowable((body: ArrayBuffer) => utf8.decode(body));

const Credentials = Schema.Struct({ username: Schema.String, password: Schema.String });

const TileProof = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("password"), by: Schema.String, password: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("code"), by: Schema.String, code: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("approval"), approvalId: Schema.String }),
]);

const providerParams: Record<Exclude<SignInProvider, "mcpOAuth">, Schema.Decoder<unknown>> = {
  password: Credentials,
  setup: Credentials,
  apiKey: Schema.Struct({ key: Schema.String }),
  deviceCode: Schema.Struct({ deviceCode: Schema.String }),
  invite: Schema.Union([
    Schema.Struct({ code: Schema.String }),
    Schema.Struct({ code: Schema.String, username: Schema.String, password: Schema.String }),
  ]),
  reset: Schema.Struct({ code: Schema.String, password: Schema.String }),
  tile: Schema.Struct({
    device: Schema.String,
    userId: Schema.String,
    proof: Schema.optionalKey(TileProof),
  }),
  guest: Schema.Struct({ code: Schema.String, name: Schema.String }),
  grant: Schema.Struct({ userId: Schema.String, grant: Schema.String }),
};

const Tokens = Schema.Struct({ token: Schema.String, refreshToken: Schema.String });

const Refusal = Schema.Struct({
  code: Schema.Union([ErrorCode, Schema.Literals(signInWaitingCodes)]),
  message: Schema.String,
});

/** What the core's HTTP API answers for `auth:signIn` (Convex's `POST /api/action`). */
const CoreAnswer = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("success"),
    value: Schema.Struct({ tokens: Schema.NullOr(Tokens) }),
  }),
  Schema.Struct({ status: Schema.Literal("error"), errorData: Schema.optionalKey(Refusal) }),
]);

type Answer =
  | { readonly kind: "signed"; readonly tokens: typeof Tokens.Type | null }
  | { readonly kind: "refused"; readonly refusal: typeof Refusal.Type }
  | { readonly kind: "failed" }
  | { readonly kind: "unreachable" };

const CORE_TIMEOUT = Duration.seconds(30);

const NO_STORE = { "cache-control": "no-store" };

const refusalResponse = (status: number, code: string, message: string) =>
  HttpServerResponse.jsonUnsafe({ code, message }, { status, headers: NO_STORE });

const relayTo = (client: HttpClient.HttpClient, coreUrl: string) => {
  const url = `${coreUrl.replace(/\/+$/u, "")}/api/action`;

  return Effect.fn("SignInBoundary.relay")(function* (signIn: {
    readonly provider: SignInProvider;
    readonly params: Readonly<Record<string, Schema.Json>>;
  }) {
    const answer = yield* client
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe({ path: "auth:signIn", args: signIn, format: "json" }),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.schemaBodyJson(CoreAnswer)),
        Effect.timeout(CORE_TIMEOUT),
        Effect.map((decoded): Answer =>
          decoded.status === "success"
            ? { kind: "signed", tokens: decoded.value.tokens }
            : decoded.errorData === undefined
              ? { kind: "failed" }
              : { kind: "refused", refusal: decoded.errorData },
        ),
        Effect.catchTags({
          HttpClientError: () => Effect.succeed<Answer>({ kind: "unreachable" }),
          TimeoutError: () => Effect.succeed<Answer>({ kind: "unreachable" }),
          SchemaError: () => Effect.succeed<Answer>({ kind: "failed" }),
        }),
      );

    return answer;
  });
};

/** Whether `headers` declare a body the route reads: a `Content-Length` within its limit. */
const fitsBody = (headers: Readonly<Record<string, string | undefined>>): boolean => {
  const length = headers["content-length"];
  const declared = Number(length);

  return (
    length !== undefined &&
    headers["transfer-encoding"] === undefined &&
    Number.isSafeInteger(declared) &&
    declared <= SIGN_IN_BODY_MAX_BYTES
  );
};

/** Where the core is, for the route's relay, and which requests came in at the guest door. */
export interface Options {
  readonly coreUrl: string;
  /** Whether a request whose `Host` header is `host` came in at the guest door. */
  readonly atGuestDoor: (host: string | undefined) => boolean;
}

/**
 * Adds `POST SIGN_IN_PATH`, relaying sign-ins to the core at `options.coreUrl`, guests' alone from
 * the guest door.
 */
export const layer = (
  options: Options,
): Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | HttpClient.HttpClient | Passes | SignInBudget
> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const passes = yield* Passes;
      const relay = relayTo(yield* HttpClient.HttpClient, options.coreUrl);
      const budget = yield* SignInBudget;

      const signIn = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const address = clientAddress(request.remoteAddress, request.headers["x-forwarded-for"]);
        const door = options.atGuestDoor(request.headers["host"]) ? "guest" : "household";
        const admission = budget.take("signIn", door, address, yield* Clock.currentTimeMillis);

        if (!admission.admitted) {
          yield* Effect.logDebug("SignInBoundary.limited");

          return retryAfter(
            refusalResponse(
              429,
              "rate_limited",
              `Too many sign-in attempts from this address; try again in ${String(admission.retryAfterSeconds)} seconds`,
            ),
            admission.retryAfterSeconds,
          );
        }

        if (!fitsBody(request.headers)) {
          return refusalResponse(
            400,
            "invalid_args",
            "Send a sign-in of at most 16 KiB with a Content-Length",
          );
        }

        const body = Option.getSuccess(yield* Effect.result(request.arrayBuffer)).pipe(
          Option.flatMap(textBody),
          Option.flatMap(decodeBody),
        );

        if (Option.isNone(body)) {
          return refusalResponse(400, "invalid_args", "Send a sign-in as { provider, params }");
        }

        const { provider, params: sent } = body.value;

        if (provider === "mcpOAuth") {
          return refusalResponse(403, "forbidden", "MCP OAuth tokens work only at /mcp");
        }

        if (provider !== "guest" && door === "guest") {
          yield* Effect.logDebug("SignInBoundary.guestDoor").pipe(
            Effect.annotateLogs({ provider }),
          );

          return refusalResponse(403, "forbidden", "Only guests sign in at this address");
        }

        const { [PASS_PARAM]: _sent, ...params } = sent;

        const valid = Schema.decodeOption(providerParams[provider])(params, {
          onExcessProperty: "error",
        });

        if (Option.isNone(valid)) {
          return refusalResponse(400, "invalid_args", "Invalid parameters for this sign-in method");
        }

        const pass = yield* passes.pass(provider, params, address, door);
        const answer = yield* relay({ provider, params: { ...params, [PASS_PARAM]: pass } });

        yield* Effect.logInfo("SignInBoundary.relayed").pipe(
          Effect.annotateLogs({
            provider,
            outcome: answer.kind === "refused" ? answer.refusal.code : answer.kind,
          }),
        );

        return Match.value(answer).pipe(
          Match.discriminatorsExhaustive("kind")({
            signed: ({ tokens }) =>
              HttpServerResponse.jsonUnsafe({ tokens }, { headers: NO_STORE }),
            refused: ({ refusal }) =>
              refusalResponse(signInRefusalStatus[refusal.code], refusal.code, refusal.message),
            failed: () => refusalResponse(500, "internal", "The core failed while signing in"),
            unreachable: () =>
              refusalResponse(502, "internal", "The server could not reach the core"),
          }),
        );
      }).pipe(Effect.withSpan("SignInBoundary.signIn"));

      yield* router.add("POST", SIGN_IN_PATH, signIn);
    }),
  );
