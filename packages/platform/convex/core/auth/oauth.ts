import {
  buildCallbackRedirectUrl,
  computeS256Challenge,
  isValidCodeChallenge,
  isValidCodeVerifier,
  matchesMcpResource,
  normalizeClientName,
  normalizeResourceUri,
  OAUTH_ACCESS_PREFIX,
  OAUTH_ACCESS_TOKEN_LIFETIME_MS,
  OAUTH_CODE_LIFETIME_MS,
  OAUTH_CODE_PREFIX,
  OAUTH_MCP_SCOPE,
  OAUTH_REDIRECT_URIS_MAX,
  OAUTH_REFRESH_TOKEN_LIFETIME_MS,
  OAUTH_REQUEST_LIFETIME_MS,
  OAUTH_STATE_MAX,
  parseOAuthClientId,
  validateRedirectUri,
} from "@lar-media/contracts/mcp-oauth";
import { makeFunctionReference } from "convex/server";
import { v } from "convex/values";
import type { Value } from "convex/values";

import { register } from "../../../commands/core/auth/oauth";
import { credentialScope } from "../../../commands/scopes";
import { internal } from "../../_generated/api";
import type { Doc } from "../../_generated/dataModel";
import { internalMutation, internalQuery } from "../../_generated/server";
import { agentsFromInternet, guestAccessOf, usableFromInternet } from "../guests/model";
import { fail } from "../lib/errors";
import {
  constantTimeEqual,
  formatSecret,
  parseSecret,
  randomSecret,
  sha256Hex,
} from "../lib/secrets";
import { serverMutation, serverQuery } from "../lib/serverFacing";
import { endKeySessions, keyWorks, openSession } from "../sessions";
import type { SignedIn } from "../sessions";
import { deleteKey } from "./apiKeys";
import { callerUser, refuseKeys, requireCaller } from "./caller";
import { behindBoundary, spendPass, spentPass } from "./passes";

const DAY_MS = 24 * 60 * 60 * 1000;

const EXPIRY_DAYS_MAX = 365;

const CLIENTS_MAX = 500;

const PENDING_REQUESTS_MAX = 100;

/** How long a consumed authorization request stays before sweep, catching delayed code replay. */
const CONSUMED_REPLAY_WINDOW_MS = 60 * 60 * 1000;

/** How many rotated refresh token hashes one grant remembers for reuse detection. */
const USED_REFRESH_HASHES_MAX = 64;

const BAD_TOKEN = "This API key does not work";

const NO_REQUEST = "No such authorization request";

const oauthDoor = v.union(v.literal("household"), v.literal("guest"));

const oauthApplicationType = v.union(v.literal("native"), v.literal("web"));

const oauthSignInParams = { token: v.string(), resource: v.string() };

const parseOAuthSignInParams = makeFunctionReference<
  "query",
  Partial<Record<string, Value | undefined>>,
  { readonly token: string; readonly resource: string }
>("core/auth/oauth:parse");

/** Checks the `mcpOAuth` sign-in params' shape. */
export const parse = internalQuery({
  args: oauthSignInParams,
  returns: v.object(oauthSignInParams),
  handler: (_ctx, args) => args,
});

/**
 * The MCP OAuth access-token sign-in provider. Only `/mcp` redeems access tokens with a
 * server-signed pass (`SignInBoundary` refuses `mcpOAuth`), so an OAuth access token can never
 * open a general account session.
 */
export const mcpOAuthProvider = behindBoundary({
  id: "mcpOAuth",
  authorize: async (params, ctx, pass): Promise<SignedIn> => {
    const { token, resource } = await ctx.runQuery(parseOAuthSignInParams, params);
    const parsed = parseSecret(OAUTH_ACCESS_PREFIX, token);

    if (parsed === null) return fail("unauthenticated", BAD_TOKEN);

    const opened: SignedIn | null = await ctx.runMutation(
      internal.core.auth.oauth.redeemAccessToken,
      {
        pass,
        keyId: parsed.rowId,
        secretHash: await sha256Hex(parsed.secret),
        resource,
      },
    );

    return opened ?? fail("unauthenticated", BAD_TOKEN);
  },
});

/**
 * Redeems an opaque MCP OAuth access token into an `apiKey` session capped at the access token's
 * deadline, checking door binding, canonical resource binding, access expiry, and (at the guest
 * door) both internet switches.
 */
export const redeemAccessToken = internalMutation({
  args: {
    pass: spentPass,
    keyId: v.string(),
    secretHash: v.string(),
    resource: v.string(),
  },
  returns: v.union(v.null(), v.object({ userId: v.id("users"), sessionId: v.id("authSessions") })),
  handler: async (ctx, { pass, keyId, secretHash, resource }) => {
    await spendPass(ctx, pass, "mcpOAuth");

    const id = ctx.db.normalizeId("apiKeys", keyId);
    const key = id === null ? null : await ctx.db.get(id);

    if (key === null || !("kind" in key) || !constantTimeEqual(key.accessTokenHash, secretHash)) {
      return null;
    }

    const now = Date.now();

    if (now >= key.accessTokenExpiresAt) return null;

    if (key.door !== pass.door || !matchesMcpResource(resource, key.resource)) return null;

    const user = await ctx.db.get(key.userId);

    if (user === null || user.kind !== "person" || !keyWorks(key, user, now)) return null;

    if (pass.door === "guest" && !(await usableFromInternet(ctx.db, key))) return null;

    await ctx.db.patch(key._id, { lastUsedAt: now });

    return {
      userId: user._id,
      sessionId: await openSession(ctx, user, { kind: "apiKey", key }, now),
    };
  },
});

/** Dynamically registers a public OAuth client (RFC 7591) for `door`. */
export const registerClient = serverMutation({
  args: {
    name: v.string(),
    redirectUris: v.array(v.string()),
    applicationType: oauthApplicationType,
    door: oauthDoor,
  },
  returns: v.union(
    v.object({
      outcome: v.literal("registered"),
      clientId: v.id("oauthClients"),
      name: v.string(),
      redirectUris: v.array(v.string()),
      applicationType: oauthApplicationType,
    }),
    v.object({ outcome: v.literal("invalid_redirect_uri"), description: v.string() }),
    v.object({ outcome: v.literal("invalid_client_metadata"), description: v.string() }),
  ),
  handler: async (ctx, { name, redirectUris, applicationType, door }) => {
    if (redirectUris.length === 0 || redirectUris.length > OAUTH_REDIRECT_URIS_MAX) {
      return {
        outcome: "invalid_redirect_uri" as const,
        description: `Provide 1 to ${OAUTH_REDIRECT_URIS_MAX} redirect URIs`,
      };
    }

    const unique: Array<string> = [];

    for (const raw of redirectUris) {
      const checked = validateRedirectUri(raw);

      if (checked === null) {
        return {
          outcome: "invalid_redirect_uri" as const,
          description: "Redirect URIs must use https or http loopback without fragments",
        };
      }

      if (!unique.includes(checked.uri)) unique.push(checked.uri);
    }

    const existing = await ctx.db
      .query("oauthClients")
      .withIndex("by_last_used")
      .order("asc")
      .take(CLIENTS_MAX + 1);

    if (existing.length >= CLIENTS_MAX) {
      const excess = existing.slice(0, existing.length - CLIENTS_MAX + 1);

      await Promise.all(excess.map((row) => ctx.db.delete(row._id)));
    }

    const normalizedName = normalizeClientName(name);

    const clientId = await ctx.db.insert("oauthClients", {
      name: normalizedName,
      redirectUris: unique,
      applicationType,
      door,
      lastUsedAt: Date.now(),
    });

    return {
      outcome: "registered" as const,
      clientId,
      name: normalizedName,
      redirectUris: unique,
      applicationType,
    };
  },
});

/** Checks whether `clientId` exists on `door` and registered the exact `redirectUri`. */
export const verifyClientRedirect = serverQuery({
  args: {
    clientId: v.string(),
    redirectUri: v.string(),
    door: oauthDoor,
  },
  returns: v.object({ valid: v.boolean() }),
  handler: async (ctx, { clientId, redirectUri, door }) => {
    const rawId = parseOAuthClientId(clientId);
    const id = rawId === null ? null : ctx.db.normalizeId("oauthClients", rawId);
    const client = id === null ? null : await ctx.db.get(id);

    return {
      valid: client !== null && client.door === door && client.redirectUris.includes(redirectUri),
    };
  },
});

/** Creates a pending OAuth authorization request bound to exact client, callback, resource, and door. */
export const startAuth = serverMutation({
  args: {
    clientId: v.string(),
    redirectUri: v.string(),
    resource: v.string(),
    door: oauthDoor,
    codeChallenge: v.string(),
    clientState: v.optional(v.string()),
    requestedScopes: v.array(v.string()),
  },
  returns: v.union(
    v.object({
      outcome: v.literal("created"),
      requestId: v.id("oauthAuthRequests"),
      expiresAt: v.number(),
    }),
    v.object({ outcome: v.literal("invalid_client") }),
    v.object({ outcome: v.literal("invalid_redirect_uri") }),
    v.object({ outcome: v.literal("rate_limited") }),
  ),
  handler: async (
    ctx,
    { clientId, redirectUri, resource, door, codeChallenge, clientState, requestedScopes },
  ) => {
    const rawId = parseOAuthClientId(clientId);
    const id = rawId === null ? null : ctx.db.normalizeId("oauthClients", rawId);
    const client = id === null ? null : await ctx.db.get(id);

    if (client === null || client.door !== door) return { outcome: "invalid_client" as const };

    if (!client.redirectUris.includes(redirectUri)) {
      return { outcome: "invalid_redirect_uri" as const };
    }

    const normalizedResource = normalizeResourceUri(resource);

    if (
      normalizedResource === null ||
      !isValidCodeChallenge(codeChallenge) ||
      requestedScopes.length === 0 ||
      (clientState !== undefined && clientState.length > OAUTH_STATE_MAX)
    ) {
      return fail("invalid_args", "Invalid OAuth authorization parameters");
    }

    const now = Date.now();

    const active = await ctx.db
      .query("oauthAuthRequests")
      .withIndex("by_state_expiration", (q) => q.eq("state", "pending").gt("expiresAt", now))
      .take(PENDING_REQUESTS_MAX);

    if (active.length >= PENDING_REQUESTS_MAX) return { outcome: "rate_limited" as const };

    const expiresAt = now + OAUTH_REQUEST_LIFETIME_MS;

    await ctx.db.patch(client._id, { lastUsedAt: now });

    const base = {
      clientId: client._id,
      redirectUri,
      resource: normalizedResource,
      door,
      codeChallenge,
      requestedScopes,
      expiresAt,
      state: "pending" as const,
    };

    const requestId = await ctx.db.insert(
      "oauthAuthRequests",
      clientState === undefined ? base : { ...base, clientState },
    );

    return { outcome: "created" as const, requestId, expiresAt };
  },
});

type AuthRequestDoc = Doc<"oauthAuthRequests">;

const liveRequestState = (
  request: AuthRequestDoc,
  now: number,
): AuthRequestDoc["state"] | "expired" => {
  if (request.state === "pending" && request.expiresAt <= now) return "expired";

  if (request.state === "approved" && request.codeExpiresAt <= now) return "expired";

  return request.state;
};

const grantedScopeString = (
  requestedScopes: ReadonlyArray<string>,
  approvedScopes: ReadonlyArray<string>,
): string =>
  requestedScopes.includes(OAUTH_MCP_SCOPE) ? OAUTH_MCP_SCOPE : approvedScopes.join(" ");

/** Transitions a pending authorization request to `approved`, storing the user's explicit choices. */
export const approveRequest = internalMutation({
  args: {
    requestId: v.string(),
    scopes: v.array(credentialScope),
    expiresInDays: v.optional(v.number()),
    internet: v.optional(v.boolean()),
    codeHash: v.string(),
  },
  returns: v.object({
    requestId: v.id("oauthAuthRequests"),
    redirectUri: v.string(),
    clientState: v.optional(v.string()),
  }),
  handler: async (ctx, { requestId, scopes, expiresInDays, internet, codeHash }) => {
    const caller = refuseKeys(await requireCaller(ctx, "account"));
    const user = await callerUser(ctx, caller);
    const id = ctx.db.normalizeId("oauthAuthRequests", requestId);
    const request = id === null ? null : await ctx.db.get(id);

    if (request === null) return fail("not_found", NO_REQUEST);

    const now = Date.now();
    const state = liveRequestState(request, now);

    if (state === "expired") {
      return fail("expired", "This authorization request has expired; start again from the client");
    }

    if (request.state !== "pending") {
      return fail("conflict", "This authorization request was already answered");
    }

    const granted = [...new Set(scopes)];

    if (granted.length === 0) return fail("invalid_args", "Choose at least one scope");

    if (granted.some((scope) => !caller.scopes.includes(scope))) {
      return fail("forbidden", "A connection can hold only scopes this session holds");
    }

    const requested = request.requestedScopes.filter((scope) => scope !== OAUTH_MCP_SCOPE);

    if (requested.length > 0 && granted.some((scope) => !requested.includes(scope))) {
      return fail("invalid_args", "Choose only permissions requested by this application");
    }

    if (
      expiresInDays !== undefined &&
      (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > EXPIRY_DAYS_MAX)
    ) {
      return fail("invalid_args", `Connections expire after 1 to ${EXPIRY_DAYS_MAX} days`);
    }

    let internetEpoch: number | undefined;

    if (request.door === "guest") {
      if (internet !== true) {
        return fail("invalid_args", "Explicitly approve internet access for a public connection");
      }

      const access = await guestAccessOf(ctx.db);

      if (!agentsFromInternet(access)) {
        return fail("conflict", "Agents from the internet are off");
      }

      internetEpoch = access.agentsEpoch;
    }

    const codeExpiresAt = now + OAUTH_CODE_LIFETIME_MS;

    const approvedDoc: Extract<AuthRequestDoc, { readonly state: "approved" }> = {
      _id: request._id,
      _creationTime: request._creationTime,
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      resource: request.resource,
      door: request.door,
      codeChallenge: request.codeChallenge,
      requestedScopes: request.requestedScopes,
      expiresAt: Math.max(request.expiresAt, codeExpiresAt),
      state: "approved",
      approvedBy: user._id,
      scopes: granted,
      sessionGeneration: user.sessionGeneration,
      keyGeneration: user.keyGeneration,
      codeHash,
      codeExpiresAt,
    };

    const { _id: _omitId, _creationTime: _omitTime, ...replacement } = approvedDoc;

    if (request.clientState !== undefined) replacement.clientState = request.clientState;

    if (expiresInDays !== undefined) replacement.expiresInDays = expiresInDays;

    if (internetEpoch !== undefined) replacement.internetEpoch = internetEpoch;

    await ctx.db.replace(request._id, replacement);

    return request.clientState === undefined
      ? { requestId: request._id, redirectUri: request.redirectUri }
      : {
          requestId: request._id,
          redirectUri: request.redirectUri,
          clientState: request.clientState,
        };
  },
});

export const { lookup, approve, deny } = register({
  lookup: async (ctx, { requestId }) => {
    const id = ctx.db.normalizeId("oauthAuthRequests", requestId);
    const request = id === null ? null : await ctx.db.get(id);

    if (request === null) return fail("not_found", NO_REQUEST);

    const client = await ctx.db.get(request.clientId);

    if (client === null) return fail("not_found", NO_REQUEST);

    const now = Date.now();
    const redirectOrigin = validateRedirectUri(request.redirectUri)?.origin ?? request.redirectUri;
    const access = await guestAccessOf(ctx.db);

    return {
      requestId: request._id,
      clientName: client.name,
      redirectUri: request.redirectUri,
      redirectOrigin,
      resource: request.resource,
      door: request.door,
      requestedScopes: request.requestedScopes,
      state: liveRequestState(request, now),
      expiresAt: request.state === "approved" ? request.codeExpiresAt : request.expiresAt,
      internetAvailable: agentsFromInternet(access),
    };
  },
  approve: async (ctx, args) => {
    const secret = randomSecret(32);

    const approved = await ctx.runMutation(internal.core.auth.oauth.approveRequest, {
      ...args,
      codeHash: await sha256Hex(secret),
    });

    const code = formatSecret(OAUTH_CODE_PREFIX, approved.requestId, secret);

    return {
      redirectUrl: buildCallbackRedirectUrl(approved.redirectUri, {
        code,
        state: approved.clientState,
      }),
    };
  },
  deny: async (ctx, { requestId }) => {
    const id = ctx.db.normalizeId("oauthAuthRequests", requestId);
    const request = id === null ? null : await ctx.db.get(id);

    if (request === null) return fail("not_found", NO_REQUEST);

    const now = Date.now();
    const state = liveRequestState(request, now);

    if (state === "expired") {
      return fail("expired", "This authorization request has expired; start again from the client");
    }

    if (request.state !== "pending") {
      return fail("conflict", "This authorization request was already answered");
    }

    await ctx.db.patch(request._id, { state: "denied" });

    return {
      redirectUrl: buildCallbackRedirectUrl(request.redirectUri, {
        error: "access_denied",
        error_description: "The user denied the authorization request",
        state: request.clientState,
      }),
    };
  },
});

/**
 * Atomically exchanges an approved one-time authorization code for an OAuth `apiKeys` grant after
 * verifying code digest, PKCE S256 verifier, exact client/callback/resource/door bindings, and
 * approver standing. Replaying a consumed code revokes the grant it issued and all its sessions.
 */
export const exchangeCode = serverMutation({
  args: {
    requestId: v.string(),
    codeSecretHash: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    resource: v.optional(v.string()),
    door: oauthDoor,
    codeVerifier: v.string(),
    accessTokenHash: v.string(),
    refreshTokenHash: v.string(),
  },
  returns: v.union(
    v.object({
      outcome: v.literal("issued"),
      keyId: v.id("apiKeys"),
      expiresIn: v.number(),
      scope: v.string(),
    }),
    v.object({ outcome: v.literal("invalid_grant"), description: v.string() }),
    v.object({ outcome: v.literal("invalid_client"), description: v.string() }),
  ),
  handler: async (
    ctx,
    {
      requestId,
      codeSecretHash,
      clientId,
      redirectUri,
      resource,
      door,
      codeVerifier,
      accessTokenHash,
      refreshTokenHash,
    },
  ) => {
    const reqId = ctx.db.normalizeId("oauthAuthRequests", requestId);
    const request = reqId === null ? null : await ctx.db.get(reqId);

    if (request === null) {
      return { outcome: "invalid_grant" as const, description: "Invalid authorization code" };
    }

    if (request.state !== "approved" && request.state !== "consumed") {
      return { outcome: "invalid_grant" as const, description: "Authorization code is not valid" };
    }

    if (!constantTimeEqual(request.codeHash, codeSecretHash)) {
      return { outcome: "invalid_grant" as const, description: "Invalid authorization code" };
    }

    const now = Date.now();

    if (request.state === "approved" && now >= request.codeExpiresAt) {
      return { outcome: "invalid_grant" as const, description: "Authorization code expired" };
    }

    const rawClientId = parseOAuthClientId(clientId);

    const parsedClientId =
      rawClientId === null ? null : ctx.db.normalizeId("oauthClients", rawClientId);

    if (parsedClientId !== request.clientId) {
      return { outcome: "invalid_client" as const, description: "Client mismatch" };
    }

    if (request.door !== door) {
      return { outcome: "invalid_grant" as const, description: "Door mismatch" };
    }

    if (request.redirectUri !== redirectUri) {
      return { outcome: "invalid_grant" as const, description: "Redirect URI mismatch" };
    }

    if (resource !== undefined && !matchesMcpResource(resource, request.resource)) {
      return { outcome: "invalid_grant" as const, description: "Resource mismatch" };
    }

    if (!isValidCodeVerifier(codeVerifier)) {
      return { outcome: "invalid_grant" as const, description: "Invalid PKCE code_verifier" };
    }

    const derivedChallenge = await computeS256Challenge(codeVerifier);

    if (!constantTimeEqual(derivedChallenge, request.codeChallenge)) {
      return { outcome: "invalid_grant" as const, description: "PKCE verification failed" };
    }

    if (request.state === "consumed") {
      const grant = await ctx.db.get(request.keyId);

      if (grant !== null) await deleteKey(ctx, request.keyId);

      return {
        outcome: "invalid_grant" as const,
        description: "Authorization code was already used",
      };
    }

    const user = await ctx.db.get(request.approvedBy);

    if (
      user === null ||
      user.kind !== "person" ||
      user.sessionGeneration !== request.sessionGeneration ||
      user.keyGeneration !== request.keyGeneration
    ) {
      return {
        outcome: "invalid_grant" as const,
        description: "Approving account or session is no longer valid",
      };
    }

    if (request.door === "guest") {
      const access = await guestAccessOf(ctx.db);

      if (!agentsFromInternet(access) || request.internetEpoch !== access.agentsEpoch) {
        return {
          outcome: "invalid_grant" as const,
          description: "Internet access is no longer enabled",
        };
      }
    }

    const client = await ctx.db.get(request.clientId);

    const expiresAt =
      request.expiresInDays === undefined ? undefined : now + request.expiresInDays * DAY_MS;

    const accessTokenExpiresAt = Math.min(
      now + OAUTH_ACCESS_TOKEN_LIFETIME_MS,
      expiresAt ?? Infinity,
    );

    const refreshTokenExpiresAt = Math.min(
      now + OAUTH_REFRESH_TOKEN_LIFETIME_MS,
      expiresAt ?? Infinity,
    );

    const redirectOrigin = validateRedirectUri(request.redirectUri)?.origin ?? request.redirectUri;

    const grantDoc: Omit<
      Extract<Doc<"apiKeys">, { readonly kind: "oauth" }>,
      "_id" | "_creationTime"
    > = {
      userId: user._id,
      name: client?.name ?? "MCP client",
      scopes: request.scopes,
      generation: user.keyGeneration,
      kind: "oauth",
      oauthClientId: request.clientId,
      oauthScope: grantedScopeString(request.requestedScopes, request.scopes),
      redirectOrigin,
      resource: request.resource,
      door: request.door,
      accessTokenHash,
      accessTokenExpiresAt,
      refreshTokenHash,
      refreshTokenExpiresAt,
      usedRefreshTokenHashes: [],
    };

    if (expiresAt !== undefined) grantDoc.expiresAt = expiresAt;

    if (request.internetEpoch !== undefined) grantDoc.internetEpoch = request.internetEpoch;

    const keyId = await ctx.db.insert("apiKeys", grantDoc);

    const consumedDoc: Omit<
      Extract<AuthRequestDoc, { readonly state: "consumed" }>,
      "_id" | "_creationTime"
    > = {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      resource: request.resource,
      door: request.door,
      codeChallenge: request.codeChallenge,
      requestedScopes: request.requestedScopes,
      expiresAt: Math.max(request.expiresAt, now + CONSUMED_REPLAY_WINDOW_MS),
      state: "consumed",
      codeHash: request.codeHash,
      approvedBy: user._id,
      keyId,
      consumedAt: now,
    };

    if (request.clientState !== undefined) consumedDoc.clientState = request.clientState;

    await ctx.db.replace(request._id, consumedDoc);

    if (client !== null) await ctx.db.patch(client._id, { lastUsedAt: now });

    return {
      outcome: "issued" as const,
      keyId,
      expiresIn: Math.max(1, Math.floor((accessTokenExpiresAt - now) / 1000)),
      scope: grantDoc.oauthScope,
    };
  },
});

/**
 * Rotates an OAuth grant's access and refresh tokens. Detects reuse of any previously rotated
 * refresh token and immediately revokes the grant and its sessions. Rechecks door, resource,
 * client, expiry, user key generation, and (at the guest door) both internet switches.
 */
export const refreshGrant = serverMutation({
  args: {
    keyId: v.string(),
    refreshSecretHash: v.string(),
    clientId: v.string(),
    resource: v.optional(v.string()),
    door: oauthDoor,
    newAccessTokenHash: v.string(),
    newRefreshTokenHash: v.string(),
  },
  returns: v.union(
    v.object({
      outcome: v.literal("issued"),
      keyId: v.id("apiKeys"),
      expiresIn: v.number(),
      scope: v.string(),
    }),
    v.object({ outcome: v.literal("invalid_grant"), description: v.string() }),
  ),
  handler: async (
    ctx,
    { keyId, refreshSecretHash, clientId, resource, door, newAccessTokenHash, newRefreshTokenHash },
  ) => {
    const id = ctx.db.normalizeId("apiKeys", keyId);
    const key = id === null ? null : await ctx.db.get(id);

    if (key === null || !("kind" in key)) {
      return { outcome: "invalid_grant" as const, description: "Invalid refresh token" };
    }

    if (key.door !== door) {
      return { outcome: "invalid_grant" as const, description: "Door mismatch" };
    }

    const rawClientId = parseOAuthClientId(clientId);

    if (rawClientId !== key.oauthClientId) {
      return { outcome: "invalid_grant" as const, description: "Client mismatch" };
    }

    if (resource !== undefined && !matchesMcpResource(resource, key.resource)) {
      return { outcome: "invalid_grant" as const, description: "Resource mismatch" };
    }

    if (key.usedRefreshTokenHashes.some((old) => constantTimeEqual(old, refreshSecretHash))) {
      await deleteKey(ctx, key._id);

      return {
        outcome: "invalid_grant" as const,
        description: "Refresh token reuse detected",
      };
    }

    if (!constantTimeEqual(key.refreshTokenHash, refreshSecretHash)) {
      return { outcome: "invalid_grant" as const, description: "Invalid refresh token" };
    }

    const now = Date.now();

    if (now >= key.refreshTokenExpiresAt) {
      return { outcome: "invalid_grant" as const, description: "Refresh token expired" };
    }

    const user = await ctx.db.get(key.userId);

    if (user === null || user.kind !== "person" || !keyWorks(key, user, now)) {
      return { outcome: "invalid_grant" as const, description: "Grant is no longer valid" };
    }

    if (key.door === "guest" && !(await usableFromInternet(ctx.db, key))) {
      return { outcome: "invalid_grant" as const, description: "Internet access is off" };
    }

    const accessTokenExpiresAt = Math.min(
      now + OAUTH_ACCESS_TOKEN_LIFETIME_MS,
      key.expiresAt ?? Infinity,
    );

    const refreshTokenExpiresAt = Math.min(
      now + OAUTH_REFRESH_TOKEN_LIFETIME_MS,
      key.expiresAt ?? Infinity,
    );

    if (accessTokenExpiresAt <= now) {
      return { outcome: "invalid_grant" as const, description: "Grant expired" };
    }

    const usedRefreshTokenHashes = [...key.usedRefreshTokenHashes, key.refreshTokenHash].slice(
      -USED_REFRESH_HASHES_MAX,
    );

    await ctx.db.patch(key._id, {
      accessTokenHash: newAccessTokenHash,
      accessTokenExpiresAt,
      refreshTokenHash: newRefreshTokenHash,
      refreshTokenExpiresAt,
      usedRefreshTokenHashes,
      lastUsedAt: now,
    });

    await endKeySessions(ctx, key._id);

    return {
      outcome: "issued" as const,
      keyId: key._id,
      expiresIn: Math.max(1, Math.floor((accessTokenExpiresAt - now) / 1000)),
      scope: key.oauthScope,
    };
  },
});

/** Revokes an OAuth grant matching `tokenKind` and `secretHash` on `door` (RFC 7009). */
export const revokeToken = serverMutation({
  args: {
    tokenKind: v.union(v.literal("access"), v.literal("refresh")),
    keyId: v.string(),
    secretHash: v.string(),
    clientId: v.optional(v.string()),
    door: oauthDoor,
  },
  returns: v.object({ revoked: v.boolean() }),
  handler: async (ctx, { tokenKind, keyId, secretHash, clientId, door }) => {
    const id = ctx.db.normalizeId("apiKeys", keyId);
    const key = id === null ? null : await ctx.db.get(id);

    if (key === null || !("kind" in key) || key.door !== door) {
      return { revoked: false };
    }

    if (clientId !== undefined) {
      const rawClientId = parseOAuthClientId(clientId);

      const parsedClientId =
        rawClientId === null ? null : ctx.db.normalizeId("oauthClients", rawClientId);

      if (parsedClientId !== key.oauthClientId) return { revoked: false };
    }

    const matched =
      tokenKind === "access"
        ? constantTimeEqual(key.accessTokenHash, secretHash)
        : constantTimeEqual(key.refreshTokenHash, secretHash) ||
          key.usedRefreshTokenHashes.some((old) => constantTimeEqual(old, secretHash));

    if (!matched) return { revoked: false };

    await deleteKey(ctx, key._id);

    return { revoked: true };
  },
});
