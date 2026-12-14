/**
 * MCP OAuth 2.1 discovery and protocol endpoints on the household door:
 *
 * - `GET /.well-known/oauth-protected-resource/mcp` (and root fallback) — RFC 9728 metadata
 * - `GET /.well-known/oauth-authorization-server` — RFC 8414 metadata
 * - `POST /api/oauth/register` — RFC 7591 dynamic public client registration
 * - `GET /api/oauth/authorize` — OAuth 2.1 authorization endpoint (PKCE S256, RFC 8707 resource)
 * - `POST /api/oauth/token` — form-encoded `authorization_code` and `refresh_token` grants
 * - `POST /api/oauth/revoke` — RFC 7009 token revocation
 *
 * Every OAuth endpoint answers 404 on the guest door so the guest door never exposes private
 * household addresses or household sign-in.
 */
import { createHash, randomBytes } from "node:crypto";

import {
  buildCallbackRedirectUrl,
  canonicalMcpResource,
  formatOAuthClientId,
  isValidCodeChallenge,
  isValidCodeVerifier,
  matchesMcpResource,
  normalizeClientName,
  OAUTH_ACCESS_PREFIX,
  OAUTH_APPROVE_PAGE_PATH,
  OAUTH_AUTH_SERVER_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_CODE_PATTERN,
  OAUTH_MCP_SCOPE,
  OAUTH_PROTECTED_RESOURCE_MCP_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  registeredRedirects,
  OAUTH_REFRESH_PREFIX,
  OAUTH_REFRESH_TOKEN_PATTERN,
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_STATE_MAX,
  OAUTH_TOKEN_PATH,
  OAUTH_ACCESS_TOKEN_PATTERN,
  parseOAuthClientId,
  parseRequestedScopes,
  validateRedirectUri,
} from "@lar-media/contracts/mcp-oauth";
import { budgetAddress } from "@lar-media/contracts/rate-limit";
import { Clock, Effect, Fiber, FiberMap, Layer, Match, Option, Schema } from "effect";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";

import { doorOf } from "../http/doors.ts";
import { clientAddress, makeLimiter, retryAfter, SignInBudget } from "../http/rate-limit.ts";
import * as MediaConfig from "../media-config.ts";
import type { OAuthStoreUnavailable } from "./oauth-store.ts";
import { OAuthStore } from "./oauth-store.ts";

/** Rate limit for dynamic client registration, per client address. */
const REGISTER_BUDGET = { burst: 10, perSecond: 0.2 } as const;

/** Rate limit for authorization starts, per client address. */
const AUTHORIZE_BUDGET = { burst: 30, perSecond: 1 } as const;

/** Rate limit for token and revocation requests, per client address. */
const TOKEN_BUDGET = { burst: 20, perSecond: 1 } as const;

const NO_STORE = {
  "cache-control": "no-store",
  pragma: "no-cache",
} as const;

const RegisterBody = Schema.Struct({
  client_name: Schema.optionalKey(Schema.String),
  redirect_uris: Schema.Array(Schema.String),
  token_endpoint_auth_method: Schema.optionalKey(Schema.String),
  grant_types: Schema.optionalKey(Schema.Array(Schema.String)),
  response_types: Schema.optionalKey(Schema.Array(Schema.String)),
  application_type: Schema.optionalKey(Schema.String),
});

const decodeRegisterBody = Schema.decodeUnknownOption(Schema.fromJsonString(RegisterBody));

const oauthError = (
  status: number,
  error: string,
  description: string,
  headers: Readonly<Record<string, string>> = {},
): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.jsonUnsafe(
    { error, error_description: description },
    { status, headers: { ...NO_STORE, ...headers } },
  );

const localErrorPage = (status: number, message: string): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.text(message, {
    status,
    headers: NO_STORE,
  });

const notFound = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.fail(
    new HttpServerError.HttpServerError({ reason: new HttpServerError.RouteNotFound({ request }) }),
  );

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const randomTokenSecret = (): string => randomBytes(32).toString("base64url");

const parsePrefixedSecret = (
  pattern: RegExp,
  value: string,
): { readonly rowId: string; readonly secret: string } | null => {
  const match = pattern.exec(value);
  const rowId = match?.[1];
  const secret = match?.[2];

  return rowId === undefined || secret === undefined ? null : { rowId, secret };
};

const isFormUrlEncoded = (contentType: string | undefined): boolean =>
  contentType !== undefined &&
  contentType.split(";", 1)[0]?.trim().toLowerCase() === "application/x-www-form-urlencoded";

const parseFormParams = (
  request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Option.Option<URLSearchParams>> =>
  Effect.gen(function* () {
    if (!isFormUrlEncoded(request.headers["content-type"])) return Option.none();

    const text = yield* Effect.result(request.text);

    return Option.map(Option.getSuccess(text), (body) => new URLSearchParams(body));
  });

const nonEmptyParam = (params: URLSearchParams, name: string): string | undefined => {
  const value = params.get(name);

  return value === null || value === "" ? undefined : value;
};

const redirectTo = (location: string): HttpServerResponse.HttpServerResponse =>
  HttpServerResponse.empty({
    status: 302,
    headers: { ...NO_STORE, location },
  });

const unavailable =
  (operation: string, local = false) =>
  (error: OAuthStoreUnavailable) => {
    const message = "The media service could not reach the core";

    const response = local
      ? localErrorPage(503, message)
      : oauthError(503, "temporarily_unavailable", message);

    return Effect.logWarning(`OAuth.${operation}_unavailable`).pipe(
      Effect.annotateLogs({ reason: error.reason }),
      Effect.as(retryAfter(response, 5)),
    );
  };

/**
 * Adds MCP OAuth discovery (`/.well-known/*`), dynamic client registration, authorization,
 * token exchange/refresh, and revocation routes to the HTTP router on the household door.
 */
export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | MediaConfig.Service
  | OAuthStore
  | SignInBudget
  | HttpRouter.Request<"Error", HttpServerError.HttpServerError>
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    const config = yield* MediaConfig.Service;
    const store = yield* OAuthStore;
    const signInBudget = yield* SignInBudget;
    const limiter = makeLimiter();

    const householdOnly = <A, E, R>(
      handler: (
        request: HttpServerRequest.HttpServerRequest,
        baseUrl: string,
      ) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const door = doorOf(request.headers["host"], config);

        if (door.kind === "guest") return yield* notFound(request);

        return yield* handler(request, door.baseUrl);
      });

    const limitFor = (
      bucket: "register" | "authorize" | "token",
      budget: { readonly burst: number; readonly perSecond: number },
      request: HttpServerRequest.HttpServerRequest,
    ) =>
      Effect.gen(function* () {
        const address = clientAddress(request.remoteAddress, request.headers["x-forwarded-for"]);
        const key = `oauth:${bucket}:${budgetAddress(address)}`;

        return limiter([[key, budget]], yield* Clock.currentTimeMillis);
      });

    const protectedResource = householdOnly((_request, baseUrl) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            resource: canonicalMcpResource(baseUrl),
            authorization_servers: [baseUrl],
            bearer_methods_supported: ["header"],
            scopes_supported: [OAUTH_MCP_SCOPE],
          },
          { headers: NO_STORE },
        ),
      ),
    );

    const authServerMetadata = householdOnly((_request, baseUrl) =>
      Effect.succeed(
        HttpServerResponse.jsonUnsafe(
          {
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}${OAUTH_AUTHORIZE_PATH}`,
            token_endpoint: `${baseUrl}${OAUTH_TOKEN_PATH}`,
            registration_endpoint: `${baseUrl}${OAUTH_REGISTER_PATH}`,
            revocation_endpoint: `${baseUrl}${OAUTH_REVOKE_PATH}`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
            revocation_endpoint_auth_methods_supported: ["none"],
            scopes_supported: [OAUTH_MCP_SCOPE],
          },
          { headers: NO_STORE },
        ),
      ),
    );

    const register = householdOnly((request) =>
      Effect.gen(function* () {
        const wait = yield* limitFor("register", REGISTER_BUDGET, request);

        if (Option.isSome(wait)) {
          return retryAfter(
            oauthError(429, "invalid_request", "Too many client registrations; try again shortly"),
            wait.value,
          );
        }

        const decoded = Option.flatMap(
          Option.getSuccess(yield* Effect.result(request.text)),
          decodeRegisterBody,
        );

        if (Option.isNone(decoded)) {
          return oauthError(
            400,
            "invalid_client_metadata",
            "Send a JSON registration request with redirect_uris",
          );
        }

        const body = decoded.value;

        if (
          body.token_endpoint_auth_method !== undefined &&
          body.token_endpoint_auth_method !== "none"
        ) {
          return oauthError(
            400,
            "invalid_client_metadata",
            'Only public clients (token_endpoint_auth_method "none") are supported',
          );
        }

        if (
          body.grant_types !== undefined &&
          body.grant_types.some(
            (grant) => grant !== "authorization_code" && grant !== "refresh_token",
          )
        ) {
          return oauthError(
            400,
            "invalid_client_metadata",
            "Only authorization_code and refresh_token grant types are supported",
          );
        }

        if (
          body.response_types !== undefined &&
          body.response_types.some((responseType) => responseType !== "code")
        ) {
          return oauthError(
            400,
            "invalid_client_metadata",
            'Only response_type "code" is supported',
          );
        }

        const applicationType = body.application_type ?? "web";

        if (applicationType !== "native" && applicationType !== "web") {
          return oauthError(
            400,
            "invalid_client_metadata",
            'application_type must be "native" or "web"',
          );
        }

        const callbacks = registeredRedirects(body.redirect_uris);

        if (callbacks.error !== undefined)
          return oauthError(400, "invalid_redirect_uri", callbacks.error);

        const result = yield* store.registerClient({
          name: normalizeClientName(body.client_name),
          redirectUris: callbacks.redirectUris,
          applicationType,
        });

        return Match.value(result).pipe(
          Match.discriminatorsExhaustive("outcome")({
            registered: ({ clientId, name, redirectUris, applicationType: appType }) =>
              HttpServerResponse.jsonUnsafe(
                {
                  client_id: formatOAuthClientId(clientId),
                  client_name: name,
                  redirect_uris: redirectUris,
                  grant_types: ["authorization_code", "refresh_token"],
                  response_types: ["code"],
                  token_endpoint_auth_method: "none",
                  application_type: appType,
                },
                { status: 201, headers: NO_STORE },
              ),
            invalid_redirect_uri: ({ description }) =>
              oauthError(400, "invalid_redirect_uri", description),
          }),
        );
      }).pipe(
        Effect.catchTag("OAuthStoreUnavailable", unavailable("register")),
        Effect.withSpan("OAuth.register"),
      ),
    );

    const authorize = householdOnly((request, baseUrl) =>
      Effect.gen(function* () {
        const wait = yield* limitFor("authorize", AUTHORIZE_BUDGET, request);

        if (Option.isSome(wait)) {
          return retryAfter(
            localErrorPage(429, "Too many authorization attempts; try again shortly"),
            wait.value,
          );
        }

        const parsedUrl = new URL(request.url, baseUrl);
        const params = parsedUrl.searchParams;
        const clientId = nonEmptyParam(params, "client_id");
        const redirectUri = nonEmptyParam(params, "redirect_uri");
        const responseType = nonEmptyParam(params, "response_type");
        const codeChallenge = nonEmptyParam(params, "code_challenge");
        const codeChallengeMethod = nonEmptyParam(params, "code_challenge_method");
        const scope = nonEmptyParam(params, "scope");
        const state = nonEmptyParam(params, "state");
        const resource = nonEmptyParam(params, "resource");

        // RFC 6749 §4.1.2.1: invalid client_id or redirect_uri MUST fail locally, never redirect.
        if (
          clientId === undefined ||
          parseOAuthClientId(clientId) === null ||
          redirectUri === undefined ||
          validateRedirectUri(redirectUri) === null
        ) {
          return localErrorPage(400, "Invalid client_id or redirect_uri");
        }

        // Only an error needs a separate lookup. A successful start verifies the callback atomically.
        const callbackError = (error: string, description: string) =>
          Effect.gen(function* () {
            const { valid } = yield* store.verifyClientRedirect({ clientId, redirectUri });

            if (!valid)
              return localErrorPage(400, "Unknown client_id or unregistered redirect_uri");

            return redirectTo(
              buildCallbackRedirectUrl(redirectUri, {
                error,
                error_description: description,
                state: state !== undefined && state.length <= OAUTH_STATE_MAX ? state : undefined,
              }),
            );
          });

        if (state !== undefined && state.length > OAUTH_STATE_MAX) {
          return yield* callbackError("invalid_request", "state parameter is too long");
        }

        if (responseType !== "code") {
          return yield* callbackError(
            "unsupported_response_type",
            'Only response_type "code" is supported',
          );
        }

        if (
          codeChallengeMethod !== "S256" ||
          codeChallenge === undefined ||
          !isValidCodeChallenge(codeChallenge)
        ) {
          return yield* callbackError("invalid_request", "PKCE S256 code_challenge is required");
        }

        const expectedResource = canonicalMcpResource(baseUrl);

        if (resource !== undefined && !matchesMcpResource(resource, expectedResource)) {
          return yield* callbackError("invalid_target", "resource does not match this MCP server");
        }

        const requestedScopes = parseRequestedScopes(scope);

        if (requestedScopes === null) {
          return yield* callbackError("invalid_scope", "Requested scope is not supported");
        }

        const requestArgs = {
          clientId,
          redirectUri,
          resource: expectedResource,
          codeChallenge,
          requestedScopes,
        };

        const started = yield* store.startAuth(
          state === undefined ? requestArgs : { ...requestArgs, clientState: state },
        );

        if (started.outcome === "rate_limited") {
          return yield* callbackError(
            "temporarily_unavailable",
            "Too many pending authorization requests",
          );
        }

        if (started.outcome !== "created")
          return localErrorPage(400, "Unknown client_id or unregistered redirect_uri");

        return redirectTo(
          `${baseUrl}${OAUTH_APPROVE_PAGE_PATH}?request=${encodeURIComponent(started.requestId)}`,
        );
      }).pipe(
        Effect.catchTag("OAuthStoreUnavailable", unavailable("authorize", true)),
        Effect.withSpan("OAuth.authorize"),
      ),
    );

    const rotations = yield* FiberMap.make<
      string,
      HttpServerResponse.HttpServerResponse,
      OAuthStoreUnavailable
    >();

    const runRotation = yield* FiberMap.runtime(rotations)();

    const issue = (
      grantType: "authorization_code" | "refresh_token",
      params: URLSearchParams,
      binding: { readonly clientId: string; readonly resource: string },
    ) =>
      Effect.gen(function* () {
        const access = randomTokenSecret();
        const refresh = randomTokenSecret();

        const result = yield* Effect.gen(function* () {
          if (grantType === "authorization_code") {
            const code = nonEmptyParam(params, "code");
            const codeVerifier = nonEmptyParam(params, "code_verifier");
            const redirectUri = nonEmptyParam(params, "redirect_uri");

            if (code === undefined || codeVerifier === undefined || redirectUri === undefined) {
              return {
                outcome: "invalid_request" as const,
                description: "code, code_verifier, and redirect_uri are required",
              };
            }

            const parsed = parsePrefixedSecret(OAUTH_CODE_PATTERN, code);

            if (parsed === null || !isValidCodeVerifier(codeVerifier)) {
              return {
                outcome: "invalid_grant" as const,
                description: "Invalid authorization code or PKCE verifier",
              };
            }

            return yield* store.exchangeCode({
              ...binding,
              requestId: parsed.rowId,
              codeSecretHash: sha256Hex(parsed.secret),
              redirectUri,
              codeVerifier,
              accessTokenHash: sha256Hex(access),
              refreshTokenHash: sha256Hex(refresh),
            });
          }

          const token = nonEmptyParam(params, "refresh_token");

          if (token === undefined)
            return {
              outcome: "invalid_request" as const,
              description: "refresh_token is required",
            };

          const parsed = parsePrefixedSecret(OAUTH_REFRESH_TOKEN_PATTERN, token);

          if (parsed === null)
            return { outcome: "invalid_grant" as const, description: "Invalid refresh token" };

          return yield* store.refreshGrant({
            ...binding,
            keyId: parsed.rowId,
            refreshSecretHash: sha256Hex(parsed.secret),
            newAccessTokenHash: sha256Hex(access),
            newRefreshTokenHash: sha256Hex(refresh),
          });
        });

        if (result.outcome !== "issued") return oauthError(400, result.outcome, result.description);

        return HttpServerResponse.jsonUnsafe(
          {
            access_token: `${OAUTH_ACCESS_PREFIX}_${result.keyId}.${access}`,
            token_type: "Bearer",
            expires_in: result.expiresIn,
            refresh_token: `${OAUTH_REFRESH_PREFIX}_${result.keyId}.${refresh}`,
            scope: result.scope,
          },
          { headers: NO_STORE },
        );
      });

    const token = householdOnly((request, baseUrl) =>
      Effect.gen(function* () {
        const wait = yield* limitFor("token", TOKEN_BUDGET, request);

        if (Option.isSome(wait)) {
          return retryAfter(
            oauthError(429, "invalid_request", "Too many token requests; try again shortly"),
            wait.value,
          );
        }

        const address = clientAddress(request.remoteAddress, request.headers["x-forwarded-for"]);

        const admission = signInBudget.take(
          "signIn",
          "household",
          address,
          yield* Clock.currentTimeMillis,
        );

        if (!admission.admitted) {
          return retryAfter(
            oauthError(429, "invalid_request", "Too many failed attempts; try again shortly"),
            admission.retryAfterSeconds,
          );
        }

        const giveBack = Effect.sync(() => signInBudget.giveBack("signIn", "household", address));
        const form = yield* parseFormParams(request);

        if (Option.isNone(form)) {
          yield* giveBack;

          return oauthError(
            400,
            "invalid_request",
            "Send an application/x-www-form-urlencoded token request",
          );
        }

        const params = form.value;
        const grantType = nonEmptyParam(params, "grant_type");

        if (grantType !== "authorization_code" && grantType !== "refresh_token") {
          yield* giveBack;

          return oauthError(
            400,
            "unsupported_grant_type",
            "Only authorization_code and refresh_token grant types are supported",
          );
        }

        const clientId = nonEmptyParam(params, "client_id");
        const requested = nonEmptyParam(params, "resource");
        const resource = canonicalMcpResource(baseUrl);

        if (requested !== undefined && !matchesMcpResource(requested, resource))
          return oauthError(400, "invalid_target", "resource does not match this MCP server");

        if (clientId === undefined)
          return oauthError(400, "invalid_request", "client_id is required");

        const operation = issue(grantType, params, { clientId, resource });

        // Concurrent retries for the same token and client join only while rotation is running.
        // FiberMap removes completed rotations so later reuse still reaches the core.
        const rotate = Effect.suspend(() => {
          const key = sha256Hex(JSON.stringify([params.get("refresh_token"), clientId, resource]));

          const running = FiberMap.getUnsafe(rotations, key);

          return Fiber.join(Option.getOrElse(running, () => runRotation(key, operation)));
        });

        const response = yield* (grantType === "refresh_token" ? rotate : operation).pipe(
          Effect.catchTag("OAuthStoreUnavailable", unavailable("token")),
        );

        if (response.status !== 400) yield* giveBack;

        return response;
      }).pipe(Effect.withSpan("OAuth.token")),
    );

    const revoke = householdOnly((request) =>
      Effect.gen(function* () {
        const wait = yield* limitFor("token", TOKEN_BUDGET, request);

        if (Option.isSome(wait)) {
          return retryAfter(
            oauthError(429, "invalid_request", "Too many revocation requests; try again shortly"),
            wait.value,
          );
        }

        const form = yield* parseFormParams(request);

        if (Option.isNone(form)) {
          return oauthError(
            400,
            "invalid_request",
            "Send an application/x-www-form-urlencoded revocation request",
          );
        }

        const params = form.value;
        const sent = nonEmptyParam(params, "token");
        const clientId = nonEmptyParam(params, "client_id");

        if (sent === undefined) {
          return oauthError(400, "invalid_request", "token is required");
        }

        const access = parsePrefixedSecret(OAUTH_ACCESS_TOKEN_PATTERN, sent);

        const refresh =
          access === null ? parsePrefixedSecret(OAUTH_REFRESH_TOKEN_PATTERN, sent) : null;

        const target =
          access !== null
            ? { tokenKind: "access" as const, ...access }
            : refresh !== null
              ? { tokenKind: "refresh" as const, ...refresh }
              : null;

        if (target !== null) {
          const args = {
            tokenKind: target.tokenKind,
            keyId: target.rowId,
            secretHash: sha256Hex(target.secret),
          };

          yield* store.revokeToken(clientId === undefined ? args : { ...args, clientId });
        }

        // RFC 7009 §2.2: unknown or already-revoked tokens answer 200 OK.
        return HttpServerResponse.empty({ status: 200, headers: NO_STORE });
      }).pipe(
        Effect.catchTag("OAuthStoreUnavailable", unavailable("revoke")),
        Effect.withSpan("OAuth.revoke"),
      ),
    );

    yield* router.add("GET", OAUTH_PROTECTED_RESOURCE_MCP_PATH, protectedResource);
    yield* router.add("GET", OAUTH_PROTECTED_RESOURCE_PATH, protectedResource);
    yield* router.add("GET", OAUTH_AUTH_SERVER_METADATA_PATH, authServerMetadata);
    yield* router.add("POST", OAUTH_REGISTER_PATH, register);
    yield* router.add("GET", OAUTH_AUTHORIZE_PATH, authorize);
    yield* router.add("POST", OAUTH_TOKEN_PATH, token);
    yield* router.add("POST", OAUTH_REVOKE_PATH, revoke);
  }),
);
