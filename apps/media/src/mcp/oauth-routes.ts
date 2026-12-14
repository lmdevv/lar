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
  OAUTH_REDIRECT_URIS_MAX,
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
import { Clock, Effect, Layer, Match, Option, Schema } from "effect";
import { HttpRouter, HttpServerError, HttpServerRequest, HttpServerResponse } from "effect/http";

import { doorOf } from "../http/doors.ts";
import { clientAddress, makeLimiter, retryAfter, SignInBudget } from "../http/rate-limit.ts";
import * as MediaConfig from "../media-config.ts";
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
  prefix: string,
  value: string,
): { readonly rowId: string; readonly secret: string } | null => {
  if (!pattern.test(value)) return null;

  const body = value.slice(prefix.length + 1);
  const dot = body.indexOf(".");

  if (dot <= 0) return null;

  return { rowId: body.slice(0, dot), secret: body.slice(dot + 1) };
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

        if (
          body.redirect_uris.length === 0 ||
          body.redirect_uris.length > OAUTH_REDIRECT_URIS_MAX
        ) {
          return oauthError(
            400,
            "invalid_redirect_uri",
            `Provide 1 to ${String(OAUTH_REDIRECT_URIS_MAX)} redirect URIs`,
          );
        }

        const validated: Array<string> = [];

        for (const raw of body.redirect_uris) {
          const checked = validateRedirectUri(raw);

          if (checked === null) {
            return oauthError(
              400,
              "invalid_redirect_uri",
              "Redirect URIs must use https or http loopback without fragments",
            );
          }

          if (!validated.includes(checked.uri)) validated.push(checked.uri);
        }

        const result = yield* store
          .registerClient({
            name: normalizeClientName(body.client_name),
            redirectUris: validated,
            applicationType,
            door: "household",
          })
          .pipe(
            Effect.catchTag("OAuthStoreUnavailable", ({ reason }) =>
              Effect.as(
                Effect.logWarning("OAuth.register_unavailable").pipe(
                  Effect.annotateLogs({ reason }),
                ),
                null,
              ),
            ),
          );

        if (result === null) {
          return retryAfter(
            oauthError(
              503,
              "temporarily_unavailable",
              "The media service could not reach the core",
            ),
            5,
          );
        }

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
            invalid_client_metadata: ({ description }) =>
              oauthError(400, "invalid_client_metadata", description),
          }),
        );
      }).pipe(Effect.withSpan("OAuth.register")),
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

        const verified = yield* store
          .verifyClientRedirect({ clientId, redirectUri, door: "household" })
          .pipe(
            Effect.catchTag("OAuthStoreUnavailable", ({ reason }) =>
              Effect.as(
                Effect.logWarning("OAuth.authorize_verify_unavailable").pipe(
                  Effect.annotateLogs({ reason }),
                ),
                null,
              ),
            ),
          );

        if (verified === null) {
          return retryAfter(localErrorPage(503, "The media service could not reach the core"), 5);
        }

        if (!verified) {
          return localErrorPage(400, "Unknown client_id or unregistered redirect_uri");
        }

        const callbackError = (error: string, description: string) =>
          redirectTo(
            buildCallbackRedirectUrl(redirectUri, {
              error,
              error_description: description,
              state: state !== undefined && state.length <= OAUTH_STATE_MAX ? state : undefined,
            }),
          );

        if (state !== undefined && state.length > OAUTH_STATE_MAX) {
          return callbackError("invalid_request", "state parameter is too long");
        }

        if (responseType !== "code") {
          return callbackError(
            "unsupported_response_type",
            'Only response_type "code" is supported',
          );
        }

        if (
          codeChallengeMethod !== "S256" ||
          codeChallenge === undefined ||
          !isValidCodeChallenge(codeChallenge)
        ) {
          return callbackError("invalid_request", "PKCE S256 code_challenge is required");
        }

        const expectedResource = canonicalMcpResource(baseUrl);

        if (resource !== undefined && !matchesMcpResource(resource, expectedResource)) {
          return callbackError("invalid_target", "resource does not match this MCP server");
        }

        const requestedScopes = parseRequestedScopes(scope);

        if (requestedScopes === null) {
          return callbackError("invalid_scope", "Requested scope is not supported");
        }

        const started = yield* store
          .startAuth({
            clientId,
            redirectUri,
            resource: expectedResource,
            door: "household",
            codeChallenge,
            clientState: state,
            requestedScopes,
          })
          .pipe(
            Effect.catchTag("OAuthStoreUnavailable", ({ reason }) =>
              Effect.as(
                Effect.logWarning("OAuth.authorize_start_unavailable").pipe(
                  Effect.annotateLogs({ reason }),
                ),
                null,
              ),
            ),
          );

        if (started === null) {
          return callbackError(
            "temporarily_unavailable",
            "The media service could not reach the core",
          );
        }

        return Match.value(started).pipe(
          Match.discriminatorsExhaustive("outcome")({
            created: ({ requestId }) =>
              redirectTo(
                `${baseUrl}${OAUTH_APPROVE_PAGE_PATH}?request=${encodeURIComponent(requestId)}`,
              ),
            invalid_client: () => localErrorPage(400, "Unknown client_id"),
            invalid_redirect_uri: () => localErrorPage(400, "Unregistered redirect_uri"),
            rate_limited: () =>
              callbackError("temporarily_unavailable", "Too many pending authorization requests"),
          }),
        );
      }).pipe(Effect.withSpan("OAuth.authorize")),
    );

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
        const expectedResource = canonicalMcpResource(baseUrl);
        const requestedResource = nonEmptyParam(params, "resource");

        if (
          requestedResource !== undefined &&
          !matchesMcpResource(requestedResource, expectedResource)
        ) {
          return oauthError(400, "invalid_target", "resource does not match this MCP server");
        }

        if (grantType === "authorization_code") {
          const code = nonEmptyParam(params, "code");
          const codeVerifier = nonEmptyParam(params, "code_verifier");
          const redirectUri = nonEmptyParam(params, "redirect_uri");
          const clientId = nonEmptyParam(params, "client_id");

          if (
            code === undefined ||
            codeVerifier === undefined ||
            redirectUri === undefined ||
            clientId === undefined
          ) {
            return oauthError(
              400,
              "invalid_request",
              "code, code_verifier, redirect_uri, and client_id are required",
            );
          }

          const parsedCode = parsePrefixedSecret(OAUTH_CODE_PATTERN, "moc", code);

          if (parsedCode === null || !isValidCodeVerifier(codeVerifier)) {
            return oauthError(400, "invalid_grant", "Invalid authorization code or PKCE verifier");
          }

          const accessSecret = randomTokenSecret();
          const refreshSecret = randomTokenSecret();

          const exchanged = yield* store
            .exchangeCode({
              requestId: parsedCode.rowId,
              codeSecretHash: sha256Hex(parsedCode.secret),
              clientId,
              redirectUri,
              resource: requestedResource,
              door: "household",
              codeVerifier,
              accessTokenHash: sha256Hex(accessSecret),
              refreshTokenHash: sha256Hex(refreshSecret),
            })
            .pipe(
              Effect.catchTag("OAuthStoreUnavailable", ({ reason }) =>
                Effect.as(
                  Effect.logWarning("OAuth.exchange_unavailable").pipe(
                    Effect.annotateLogs({ reason }),
                  ),
                  null,
                ),
              ),
            );

          if (exchanged === null) {
            yield* giveBack;

            return retryAfter(
              oauthError(
                503,
                "temporarily_unavailable",
                "The media service could not reach the core",
              ),
              5,
            );
          }

          if (exchanged.outcome === "issued") {
            yield* giveBack;

            return HttpServerResponse.jsonUnsafe(
              {
                access_token: `${OAUTH_ACCESS_PREFIX}_${exchanged.keyId}.${accessSecret}`,
                token_type: "Bearer",
                expires_in: exchanged.expiresIn,
                refresh_token: `${OAUTH_REFRESH_PREFIX}_${exchanged.keyId}.${refreshSecret}`,
                scope: exchanged.scope,
              },
              { headers: NO_STORE },
            );
          }

          return oauthError(400, exchanged.outcome, exchanged.description);
        }

        if (grantType === "refresh_token") {
          const refreshToken = nonEmptyParam(params, "refresh_token");
          const clientId = nonEmptyParam(params, "client_id");

          if (refreshToken === undefined || clientId === undefined) {
            return oauthError(400, "invalid_request", "refresh_token and client_id are required");
          }

          const parsedRefresh = parsePrefixedSecret(
            OAUTH_REFRESH_TOKEN_PATTERN,
            OAUTH_REFRESH_PREFIX,
            refreshToken,
          );

          if (parsedRefresh === null) {
            return oauthError(400, "invalid_grant", "Invalid refresh token");
          }

          const newAccessSecret = randomTokenSecret();
          const newRefreshSecret = randomTokenSecret();

          const refreshed = yield* store
            .refreshGrant({
              keyId: parsedRefresh.rowId,
              refreshSecretHash: sha256Hex(parsedRefresh.secret),
              clientId,
              resource: requestedResource,
              door: "household",
              newAccessTokenHash: sha256Hex(newAccessSecret),
              newRefreshTokenHash: sha256Hex(newRefreshSecret),
            })
            .pipe(
              Effect.catchTag("OAuthStoreUnavailable", ({ reason }) =>
                Effect.as(
                  Effect.logWarning("OAuth.refresh_unavailable").pipe(
                    Effect.annotateLogs({ reason }),
                  ),
                  null,
                ),
              ),
            );

          if (refreshed === null) {
            yield* giveBack;

            return retryAfter(
              oauthError(
                503,
                "temporarily_unavailable",
                "The media service could not reach the core",
              ),
              5,
            );
          }

          if (refreshed.outcome === "issued") {
            yield* giveBack;

            return HttpServerResponse.jsonUnsafe(
              {
                access_token: `${OAUTH_ACCESS_PREFIX}_${refreshed.keyId}.${newAccessSecret}`,
                token_type: "Bearer",
                expires_in: refreshed.expiresIn,
                refresh_token: `${OAUTH_REFRESH_PREFIX}_${refreshed.keyId}.${newRefreshSecret}`,
                scope: refreshed.scope,
              },
              { headers: NO_STORE },
            );
          }

          return oauthError(400, "invalid_grant", refreshed.description);
        }

        yield* giveBack;

        return oauthError(
          400,
          "unsupported_grant_type",
          "Only authorization_code and refresh_token grant types are supported",
        );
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

        const access = parsePrefixedSecret(OAUTH_ACCESS_TOKEN_PATTERN, OAUTH_ACCESS_PREFIX, sent);

        const refresh =
          access === null
            ? parsePrefixedSecret(OAUTH_REFRESH_TOKEN_PATTERN, OAUTH_REFRESH_PREFIX, sent)
            : null;

        const target =
          access !== null
            ? { tokenKind: "access" as const, ...access }
            : refresh !== null
              ? { tokenKind: "refresh" as const, ...refresh }
              : null;

        if (target !== null) {
          const ok = yield* store
            .revokeToken({
              tokenKind: target.tokenKind,
              keyId: target.rowId,
              secretHash: sha256Hex(target.secret),
              clientId,
              door: "household",
            })
            .pipe(
              Effect.catchTag("OAuthStoreUnavailable", ({ reason }) =>
                Effect.as(
                  Effect.logWarning("OAuth.revoke_unavailable").pipe(
                    Effect.annotateLogs({ reason }),
                  ),
                  null,
                ),
              ),
            );

          if (ok === null) {
            return retryAfter(
              oauthError(
                503,
                "temporarily_unavailable",
                "The media service could not reach the core",
              ),
              5,
            );
          }
        }

        // RFC 7009 §2.2: unknown or already-revoked tokens answer 200 OK.
        return HttpServerResponse.empty({ status: 200, headers: NO_STORE });
      }).pipe(Effect.withSpan("OAuth.revoke")),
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
