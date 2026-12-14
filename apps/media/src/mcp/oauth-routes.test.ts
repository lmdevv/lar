import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { ApiKeyId, OAuthAuthRequestId, OAuthClientId } from "@lar-media/contracts/ids";
import {
  computeS256Challenge,
  matchesMcpResource,
  OAUTH_AUTH_SERVER_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_PROTECTED_RESOURCE_MCP_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_TOKEN_PATH,
  parseOAuthClientId,
} from "@lar-media/contracts/mcp-oauth";
import type { PassDoor } from "@lar-media/contracts/sign-in";
import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Context, Effect, Exit, Layer, Redacted, Schema, Scope } from "effect";
import { FetchHttpClient, HttpServer } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";

import * as Hardening from "../http/hardening.ts";
import { cors, serve } from "../http/http-server.ts";
import * as RateLimit from "../http/rate-limit.ts";
import * as SignInPasses from "../http/sign-in-passes.ts";
import * as FakeKeyCore from "../testing/fake-key-core.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { InternetAgents } from "./internet-agents.ts";
import * as McpRoute from "./mcp-route.ts";
import * as OAuthRoutes from "./oauth-routes.ts";
import { OAuthStore } from "./oauth-store.ts";

const RING = `k1:${Buffer.alloc(32, 7).toString("base64url")}`;

const HOUSEHOLD = "http://household.test";

const GUEST_HOST = "localhost";

const EXECUTOR_CALLBACK = "http://127.0.0.1:41234/api/oauth/callback";

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

interface MemoryClient {
  readonly id: OAuthClientId;
  readonly name: string;
  readonly redirectUris: ReadonlyArray<string>;
  readonly applicationType: "native" | "web";
  readonly door: PassDoor;
}

interface MemoryRequest {
  readonly id: OAuthAuthRequestId;
  readonly clientId: OAuthClientId;
  readonly redirectUri: string;
  readonly resource: string;
  readonly door: PassDoor;
  readonly codeChallenge: string;
  readonly clientState: string | undefined;
  readonly requestedScopes: ReadonlyArray<string>;
  state: "pending" | "approved" | "denied" | "consumed";
  userId?: string;
  scopes?: ReadonlyArray<string>;
  codeHash?: string;
  keyId?: ApiKeyId;
}

interface MemoryGrant {
  readonly id: ApiKeyId;
  readonly clientId: OAuthClientId;
  readonly userId: string;
  readonly scopes: ReadonlyArray<string>;
  readonly door: PassDoor;
  readonly resource: string;
  accessTokenHash: string;
  refreshTokenHash: string;
  usedRefreshTokenHashes: Array<string>;
  revoked: boolean;
  /** Latest issued raw access token, tracked only so the test harness can sync FakeKeyCore. */
  lastAccessToken?: string;
}

interface Harness {
  readonly origin: string;
  readonly guestOrigin: string;
  readonly mcpUrl: string;
  readonly guestMcpUrl: string;
  readonly core: FakeKeyCore.FakeKeyCore;
  readonly allowAgents: (internet: boolean) => void;
  readonly approveRequest: (
    requestId: string,
    userId: string,
    scopes: ReadonlyArray<string>,
  ) => string;
  readonly registerAccessInCore: (keyId: string, token: string) => void;
  readonly revokeGrantInLar: (keyId: string) => void;
  readonly stop: () => Promise<void>;
}

const running: Array<Harness> = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((harness) => harness.stop()));
});

const start = async (): Promise<Harness> => {
  const scope = Scope.makeUnsafe();
  const fake = await Effect.runPromise(Scope.provide(FakeConvex.make, scope));
  const core = await Effect.runPromise(FakeKeyCore.make(fake, RING));
  let watched = false;
  let seq = 0;

  const nextId = (prefix: string) => {
    seq += 1;

    return `${prefix}${String(seq)}`;
  };

  const clients = new Map<string, MemoryClient>();
  const requests = new Map<string, MemoryRequest>();
  const grants = new Map<string, MemoryGrant>();

  const revokeGrant = (grant: MemoryGrant) => {
    grant.revoked = true;

    if (grant.lastAccessToken !== undefined) core.revoke(grant.lastAccessToken);
  };

  const memoryStore = Layer.succeed(
    OAuthStore,
    OAuthStore.of({
      registerClient: ({ name, redirectUris, applicationType, door }) =>
        Effect.sync(() => {
          const id = OAuthClientId.make(nextId("client"));
          const record: MemoryClient = { id, name, redirectUris, applicationType, door };

          clients.set(id, record);

          return {
            outcome: "registered",
            clientId: id,
            name,
            redirectUris,
            applicationType,
          };
        }),
      verifyClientRedirect: ({ clientId, redirectUri, door }) =>
        Effect.sync(() => {
          const raw = parseOAuthClientId(clientId);
          const client = raw === null ? undefined : clients.get(raw);

          return (
            client !== undefined &&
            client.door === door &&
            client.redirectUris.includes(redirectUri)
          );
        }),
      startAuth: ({
        clientId,
        redirectUri,
        resource,
        door,
        codeChallenge,
        clientState,
        requestedScopes,
      }) =>
        Effect.sync(() => {
          const raw = parseOAuthClientId(clientId);
          const client = raw === null ? undefined : clients.get(raw);

          if (client === undefined || client.door !== door) return { outcome: "invalid_client" };

          if (!client.redirectUris.includes(redirectUri)) {
            return { outcome: "invalid_redirect_uri" };
          }

          const id = OAuthAuthRequestId.make(nextId("req"));

          requests.set(id, {
            id,
            clientId: client.id,
            redirectUri,
            resource,
            door,
            codeChallenge,
            clientState,
            requestedScopes,
            state: "pending",
          });

          return { outcome: "created", requestId: id, expiresAt: Date.now() + 600_000 };
        }),
      exchangeCode: ({
        requestId,
        codeSecretHash,
        clientId,
        redirectUri,
        resource,
        door,
        codeVerifier,
        accessTokenHash,
        refreshTokenHash,
      }) =>
        Effect.promise(async () => {
          const req = requests.get(requestId);

          if (req === undefined) {
            return { outcome: "invalid_grant" as const, description: "Invalid code" };
          }

          if (req.state === "consumed") {
            const grant = req.keyId === undefined ? undefined : grants.get(req.keyId);

            if (grant !== undefined) revokeGrant(grant);

            return { outcome: "invalid_grant" as const, description: "Code already used" };
          }

          if (req.state !== "approved" || req.codeHash !== codeSecretHash) {
            return { outcome: "invalid_grant" as const, description: "Invalid code" };
          }

          const rawClient = parseOAuthClientId(clientId);

          if (rawClient !== req.clientId) {
            return { outcome: "invalid_client" as const, description: "Client mismatch" };
          }

          if (req.door !== door || req.redirectUri !== redirectUri) {
            return { outcome: "invalid_grant" as const, description: "Binding mismatch" };
          }

          if (resource !== undefined && !matchesMcpResource(resource, req.resource)) {
            return { outcome: "invalid_grant" as const, description: "Resource mismatch" };
          }

          if ((await computeS256Challenge(codeVerifier)) !== req.codeChallenge) {
            return { outcome: "invalid_grant" as const, description: "PKCE failed" };
          }

          const keyId = ApiKeyId.make(nextId("key"));

          grants.set(keyId, {
            id: keyId,
            clientId: req.clientId,
            userId: req.userId ?? "ada",
            scopes: req.scopes ?? [],
            door: req.door,
            resource: req.resource,
            accessTokenHash,
            refreshTokenHash,
            usedRefreshTokenHashes: [],
            revoked: false,
          });
          req.state = "consumed";
          req.keyId = keyId;

          return { outcome: "issued" as const, keyId, expiresIn: 900, scope: "mcp" };
        }),
      refreshGrant: ({
        keyId,
        refreshSecretHash,
        clientId,
        resource,
        door,
        newAccessTokenHash,
        newRefreshTokenHash,
      }) =>
        Effect.sync(() => {
          const grant = grants.get(keyId);

          if (grant === undefined || grant.revoked || grant.door !== door) {
            return { outcome: "invalid_grant" as const, description: "Invalid refresh token" };
          }

          if (parseOAuthClientId(clientId) !== grant.clientId) {
            return { outcome: "invalid_grant" as const, description: "Client mismatch" };
          }

          if (resource !== undefined && !matchesMcpResource(resource, grant.resource)) {
            return { outcome: "invalid_grant" as const, description: "Resource mismatch" };
          }

          if (grant.usedRefreshTokenHashes.includes(refreshSecretHash)) {
            revokeGrant(grant);

            return { outcome: "invalid_grant" as const, description: "Refresh reuse detected" };
          }

          if (grant.refreshTokenHash !== refreshSecretHash) {
            return { outcome: "invalid_grant" as const, description: "Invalid refresh token" };
          }

          grant.usedRefreshTokenHashes.push(grant.refreshTokenHash);
          grant.accessTokenHash = newAccessTokenHash;
          grant.refreshTokenHash = newRefreshTokenHash;

          if (grant.lastAccessToken !== undefined) core.revoke(grant.lastAccessToken);

          return { outcome: "issued" as const, keyId: grant.id, expiresIn: 900, scope: "mcp" };
        }),
      revokeToken: ({ tokenKind, keyId, secretHash, clientId, door }) =>
        Effect.sync(() => {
          const grant = grants.get(keyId);

          if (grant === undefined || grant.revoked || grant.door !== door) return false;

          if (clientId !== undefined && parseOAuthClientId(clientId) !== grant.clientId) {
            return false;
          }

          const matched =
            tokenKind === "access"
              ? grant.accessTokenHash === secretHash
              : grant.refreshTokenHash === secretHash ||
                grant.usedRefreshTokenHashes.includes(secretHash);

          if (!matched) return false;

          revokeGrant(grant);

          return true;
        }),
    }),
  );

  const config = testConfigLayer({
    LAR_BASE_URL: HOUSEHOLD,
    LAR_GUEST_URL: `http://${GUEST_HOST}`,
    LOG_LEVEL: "error",
  });

  const agents = Layer.succeed(
    InternetAgents,
    InternetAgents.of({ allowed: Effect.sync(() => watched) }),
  );

  const app = serve(
    Layer.mergeAll(
      McpRoute.layer({ coreUrl: fake.url }),
      OAuthRoutes.layer,
      Hardening.layer,
      RateLimit.layer,
      cors,
    ),
    McpRoute.shutDoor,
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provide(
      Layer.mergeAll(
        SignInPasses.layer(Redacted.make(RING)).pipe(Layer.orDie),
        RateLimit.signInBudgetLayer,
        agents,
        memoryStore,
        FetchHttpClient.layer,
      ),
    ),
    Layer.provide(config),
  );

  const built = await Effect.runPromise(Layer.buildWithScope(app, scope));
  const address = HttpServer.formatAddress(Context.get(built, HttpServer.HttpServer).address);
  const port = new URL(address).port;
  const origin = `http://127.0.0.1:${port}`;
  const guestOrigin = `http://${GUEST_HOST}:${port}`;

  const harness: Harness = {
    origin,
    guestOrigin,
    mcpUrl: `${origin}/mcp`,
    guestMcpUrl: `${guestOrigin}/mcp`,
    core,
    allowAgents: (internet) => {
      watched = internet;
      core.allowAgents(internet);
    },
    approveRequest: (requestId, userId, scopes) => {
      const req = requests.get(requestId);

      if (req === undefined) throw new Error(`Unknown request ${requestId}`);

      const secret = randomBytes(32).toString("base64url");

      req.state = "approved";
      req.userId = userId;
      req.scopes = scopes;
      req.codeHash = sha256Hex(secret);

      return `moc_${requestId}.${secret}`;
    },
    registerAccessInCore: (keyId, token) => {
      const grant = grants.get(keyId);

      if (grant === undefined) throw new Error(`Unknown grant ${keyId}`);

      grant.lastAccessToken = token;
      core.registerOAuthAccess({
        token,
        userId: grant.userId,
        scopes: grant.scopes,
        door: grant.door,
        resource: grant.resource,
        expiresAt: Date.now() + 900_000,
      });
    },
    revokeGrantInLar: (keyId) => {
      const grant = grants.get(keyId);

      if (grant !== undefined) revokeGrant(grant);
    },
    stop: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };

  running.push(harness);

  return harness;
};

const formPost = (
  url: string,
  fields: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>> = {},
) =>
  fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });

const RegisterResponse = Schema.Struct({
  client_id: Schema.String,
  client_name: Schema.String,
  redirect_uris: Schema.Array(Schema.String),
  application_type: Schema.String,
  token_endpoint_auth_method: Schema.String,
});

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  token_type: Schema.String,
  expires_in: Schema.Finite,
  refresh_token: Schema.String,
  scope: Schema.String,
});

const decodeRegister = Schema.decodeUnknownSync(RegisterResponse);

const decodeTokens = Schema.decodeUnknownSync(TokenResponse);

const keyIdOfToken = (token: string): string => {
  const after = token.slice(token.indexOf("_") + 1);

  return after.slice(0, after.indexOf("."));
};

describe("MCP OAuth routes", () => {
  it("runs the full Executor Local flow: discovery, registration, PKCE S256, scoped MCP tools, refresh rotation, and revocation", async () => {
    const harness = await start();

    const challenge = await fetch(harness.mcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });

    expect(challenge.status).toBe(401);
    expect(challenge.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${HOUSEHOLD}${OAUTH_PROTECTED_RESOURCE_MCP_PATH}"`,
    );

    const prm = await fetch(`${harness.origin}${OAUTH_PROTECTED_RESOURCE_MCP_PATH}`);

    expect(prm.status).toBe(200);
    expect(await prm.json()).toEqual({
      resource: `${HOUSEHOLD}/mcp`,
      authorization_servers: [HOUSEHOLD],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    });

    const prmRoot = await fetch(`${harness.origin}${OAUTH_PROTECTED_RESOURCE_PATH}`);

    expect(prmRoot.status).toBe(200);

    const asMeta = await fetch(`${harness.origin}${OAUTH_AUTH_SERVER_METADATA_PATH}`);

    expect(asMeta.status).toBe(200);
    expect(await asMeta.json()).toEqual({
      issuer: HOUSEHOLD,
      authorization_endpoint: `${HOUSEHOLD}${OAUTH_AUTHORIZE_PATH}`,
      token_endpoint: `${HOUSEHOLD}${OAUTH_TOKEN_PATH}`,
      registration_endpoint: `${HOUSEHOLD}${OAUTH_REGISTER_PATH}`,
      revocation_endpoint: `${HOUSEHOLD}${OAUTH_REVOKE_PATH}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["mcp"],
    });

    const registered = await fetch(`${harness.origin}${OAUTH_REGISTER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Executor",
        application_type: "native",
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        redirect_uris: [EXECUTOR_CALLBACK],
      }),
    });

    expect(registered.status).toBe(201);
    const client = decodeRegister(await registered.json());

    expect(client.client_id).toMatch(/^mc_/u);
    expect(client.client_name).toBe("Executor");
    expect(client.redirect_uris).toEqual([EXECUTOR_CALLBACK]);
    expect(client.application_type).toBe("native");
    expect(client.token_endpoint_auth_method).toBe("none");

    const verifier = randomBytes(32).toString("base64url");
    const codeChallenge = await computeS256Challenge(verifier);
    const authUrl = new URL(`${harness.origin}${OAUTH_AUTHORIZE_PATH}`);

    authUrl.searchParams.set("client_id", client.client_id);
    authUrl.searchParams.set("redirect_uri", EXECUTOR_CALLBACK);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "mcp");
    authUrl.searchParams.set("resource", `${HOUSEHOLD}/mcp`);
    authUrl.searchParams.set("code_challenge", codeChallenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "executor-state-123");

    const authResponse = await fetch(authUrl, { redirect: "manual" });

    expect(authResponse.status).toBe(302);
    const approveLocation = authResponse.headers.get("location") ?? "";
    const approveUrl = new URL(approveLocation);

    expect(approveUrl.origin).toBe(HOUSEHOLD);
    expect(approveUrl.pathname).toBe("/oauth/approve");
    const requestId = approveUrl.searchParams.get("request") ?? "";

    expect(requestId).not.toBe("");

    const code = harness.approveRequest(requestId, "ada", ["music:read"]);

    const badVerifier = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "authorization_code",
      code,
      code_verifier: "wrong-verifier-with-enough-length-to-pass-syntax-check",
      redirect_uri: EXECUTOR_CALLBACK,
      client_id: client.client_id,
      resource: `${HOUSEHOLD}/mcp`,
    });

    expect(badVerifier.status).toBe(400);
    expect(await badVerifier.json()).toMatchObject({ error: "invalid_grant" });

    const wrongResource = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: EXECUTOR_CALLBACK,
      client_id: client.client_id,
      resource: "http://other.test/mcp",
    });

    expect(wrongResource.status).toBe(400);
    expect(await wrongResource.json()).toMatchObject({ error: "invalid_target" });

    const exchanged = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: EXECUTOR_CALLBACK,
      client_id: client.client_id,
      resource: `${HOUSEHOLD}/mcp`,
    });

    expect(exchanged.status).toBe(200);
    const tokens = decodeTokens(await exchanged.json());

    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toMatch(/^moa_/u);
    expect(tokens.refresh_token).toMatch(/^mor_/u);
    expect(tokens.expires_in).toBe(900);
    expect(tokens.scope).toBe("mcp");

    const grantId = keyIdOfToken(tokens.access_token);

    harness.registerAccessInCore(grantId, tokens.access_token);

    const mcp = new Client({ name: "executor-test", version: "2.0.0-beta.90" });

    const headers = { authorization: `Bearer ${tokens.access_token}` };

    const transport = new StreamableHTTPClientTransport(new URL(harness.mcpUrl), {
      requestInit: { headers },
    });

    await mcp.connect(transport);
    const sessionId = transport.sessionId;

    expect(sessionId).toBeTruthy();

    const listed = await mcp.listTools();
    const names = listed.tools.map((t) => t.name);

    expect(names).toContain("music_playlists_list");
    expect(names).not.toContain("music_playlists_create");
    expect(names).not.toContain("core_auth_oauth_approve");

    const readResult = await mcp.callTool({
      name: "music_playlists_list",
      arguments: { paginationOpts: { numItems: 10, cursor: null } },
    });

    expect(readResult.isError).not.toBe(true);

    const missingClient = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      resource: `${HOUSEHOLD}/mcp`,
    });

    expect(missingClient.status).toBe(400);

    const refreshed = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
      resource: `${HOUSEHOLD}/mcp`,
    });

    expect(refreshed.status).toBe(200);
    const rotated = decodeTokens(await refreshed.json());

    expect(rotated.access_token).not.toBe(tokens.access_token);
    expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
    harness.registerAccessInCore(grantId, rotated.access_token);

    headers.authorization = `Bearer ${rotated.access_token}`;
    expect((await mcp.listTools()).tools.map((t) => t.name)).toEqual(names);
    expect(transport.sessionId).toBe(sessionId);

    headers.authorization = `Bearer ${tokens.access_token}`;
    await expect(mcp.listTools()).rejects.toMatchObject({ code: 401 });

    headers.authorization = `Bearer ${rotated.access_token}`;

    const afterRefresh = await mcp.callTool({
      name: "music_playlists_list",
      arguments: { paginationOpts: { numItems: 10, cursor: null } },
    });

    expect(afterRefresh.isError).not.toBe(true);

    const revoked = await formPost(`${harness.origin}${OAUTH_REVOKE_PATH}`, {
      token: rotated.refresh_token,
      client_id: client.client_id,
    });

    expect(revoked.status).toBe(200);

    await expect(mcp.listTools()).rejects.toMatchObject({ code: 401 });

    const afterRevokeRefresh = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "refresh_token",
      refresh_token: rotated.refresh_token,
      client_id: client.client_id,
    });

    expect(afterRevokeRefresh.status).toBe(400);
    expect(await afterRevokeRefresh.json()).toMatchObject({ error: "invalid_grant" });

    await mcp.close();
  });

  it("keeps MCP sessions separate for grants with the same owner and scopes", async () => {
    const harness = await start();

    const issue = (grantId: string) => {
      const token = `moa_${grantId}.${randomBytes(32).toString("base64url")}`;

      harness.core.registerOAuthAccess({
        token,
        userId: "ada",
        scopes: ["music:read", "music:edit"],
        door: "household",
        resource: `${HOUSEHOLD}/mcp`,
        expiresAt: Date.now() + 900_000,
      });

      return `Bearer ${token}`;
    };

    const first = issue("first");
    const headers = { authorization: first };
    const mcp = new Client({ name: "executor-test", version: "2.0.0-beta.90" });

    await mcp.connect(
      new StreamableHTTPClientTransport(new URL(harness.mcpUrl), { requestInit: { headers } }),
    );

    headers.authorization = issue("second");
    await expect(mcp.listTools()).rejects.toMatchObject({ code: 404 });

    headers.authorization = first;
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toContain(
      "music_playlists_create",
    );

    harness.core.narrowAccess("ada", ["music:read"]);
    await expect(mcp.listTools()).rejects.toMatchObject({ code: 404 });
    await mcp.close();
  });

  it("fails invalid callbacks locally, rejects code replay and refresh reuse, and revokes the grant", async () => {
    const harness = await start();

    const badReg = await fetch(`${harness.origin}${OAUTH_REGISTER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Evil",
        token_endpoint_auth_method: "none",
        redirect_uris: ["http://evil.example/cb"],
      }),
    });

    expect(badReg.status).toBe(400);
    expect(await badReg.json()).toMatchObject({ error: "invalid_redirect_uri" });

    const confidential = await fetch(`${harness.origin}${OAUTH_REGISTER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Confidential",
        token_endpoint_auth_method: "client_secret_basic",
        redirect_uris: [EXECUTOR_CALLBACK],
      }),
    });

    expect(confidential.status).toBe(400);
    expect(await confidential.json()).toMatchObject({ error: "invalid_client_metadata" });

    const registered = await fetch(`${harness.origin}${OAUTH_REGISTER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Executor",
        application_type: "native",
        token_endpoint_auth_method: "none",
        redirect_uris: [EXECUTOR_CALLBACK],
      }),
    });

    const { client_id } = decodeRegister(await registered.json());

    const wrongCb = new URL(`${harness.origin}${OAUTH_AUTHORIZE_PATH}`);

    wrongCb.searchParams.set("client_id", client_id);
    wrongCb.searchParams.set("redirect_uri", "https://evil.example/cb");
    wrongCb.searchParams.set("response_type", "code");
    const wrongCbResp = await fetch(wrongCb, { redirect: "manual" });

    expect(wrongCbResp.status).toBe(400);
    expect(wrongCbResp.headers.get("location")).toBeNull();

    const badPkce = new URL(`${harness.origin}${OAUTH_AUTHORIZE_PATH}`);

    badPkce.searchParams.set("client_id", client_id);
    badPkce.searchParams.set("redirect_uri", EXECUTOR_CALLBACK);
    badPkce.searchParams.set("response_type", "code");
    badPkce.searchParams.set("code_challenge_method", "plain");
    badPkce.searchParams.set("code_challenge", "abc");
    badPkce.searchParams.set("state", "keep-me");
    const badPkceResp = await fetch(badPkce, { redirect: "manual" });

    expect(badPkceResp.status).toBe(302);
    const errCallback = new URL(badPkceResp.headers.get("location") ?? "");

    expect(errCallback.origin + errCallback.pathname).toBe(EXECUTOR_CALLBACK);
    expect(errCallback.searchParams.get("error")).toBe("invalid_request");
    expect(errCallback.searchParams.get("state")).toBe("keep-me");

    const verifier = randomBytes(32).toString("base64url");
    const challenge = await computeS256Challenge(verifier);
    const startUrl = new URL(`${harness.origin}${OAUTH_AUTHORIZE_PATH}`);

    startUrl.searchParams.set("client_id", client_id);
    startUrl.searchParams.set("redirect_uri", EXECUTOR_CALLBACK);
    startUrl.searchParams.set("response_type", "code");
    startUrl.searchParams.set("code_challenge", challenge);
    startUrl.searchParams.set("code_challenge_method", "S256");

    const startResp = await fetch(startUrl, { redirect: "manual" });

    const reqId =
      new URL(startResp.headers.get("location") ?? "").searchParams.get("request") ?? "";

    const code = harness.approveRequest(reqId, "ada", ["music:read"]);

    const first = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: EXECUTOR_CALLBACK,
      client_id,
    });

    expect(first.status).toBe(200);
    const firstTokens = decodeTokens(await first.json());

    harness.registerAccessInCore(keyIdOfToken(firstTokens.access_token), firstTokens.access_token);

    const replay = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: EXECUTOR_CALLBACK,
      client_id,
    });

    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: "invalid_grant" });

    const deadRefresh = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "refresh_token",
      refresh_token: firstTokens.refresh_token,
      client_id,
    });

    expect(deadRefresh.status).toBe(400);
  });

  it("keeps the guest door completely shut to OAuth discovery and endpoints with no private address exposure", async () => {
    const harness = await start();

    const oauthPaths = [
      ["GET", OAUTH_PROTECTED_RESOURCE_MCP_PATH],
      ["GET", OAUTH_PROTECTED_RESOURCE_PATH],
      ["GET", OAUTH_AUTH_SERVER_METADATA_PATH],
      ["POST", OAUTH_REGISTER_PATH],
      ["GET", OAUTH_AUTHORIZE_PATH],
      ["POST", OAUTH_TOKEN_PATH],
      ["POST", OAUTH_REVOKE_PATH],
    ] as const;

    const checkGuestDoor = async (internet: boolean) => {
      harness.allowAgents(internet);

      const checks = await Promise.all(
        oauthPaths.map(async ([method, path]) => {
          const init: RequestInit =
            method === "POST"
              ? { method, headers: { "content-type": "application/json" }, body: "{}" }
              : { method };

          const res = await fetch(`${harness.guestOrigin}${path}`, init);

          return {
            label: `${String(internet)} ${method} ${path}`,
            status: res.status,
            text: await res.text(),
          };
        }),
      );

      for (const item of checks) {
        expect(item.status, item.label).toBe(404);
        expect(item.text, item.label).not.toContain(HOUSEHOLD);
      }
    };

    await checkGuestDoor(false);
    await checkGuestDoor(true);

    const guestChallenge = await fetch(harness.guestMcpUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });

    expect(guestChallenge.status).toBe(401);
    expect(guestChallenge.headers.get("www-authenticate")).toBe("Bearer");
    expect(await guestChallenge.text()).not.toContain(HOUSEHOLD);

    const registered = await fetch(`${harness.origin}${OAUTH_REGISTER_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Executor",
        application_type: "native",
        token_endpoint_auth_method: "none",
        redirect_uris: [EXECUTOR_CALLBACK],
      }),
    });

    const { client_id } = decodeRegister(await registered.json());
    const verifier = randomBytes(32).toString("base64url");
    const challenge = await computeS256Challenge(verifier);
    const authUrl = new URL(`${harness.origin}${OAUTH_AUTHORIZE_PATH}`);

    authUrl.searchParams.set("client_id", client_id);
    authUrl.searchParams.set("redirect_uri", EXECUTOR_CALLBACK);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const startResp = await fetch(authUrl, { redirect: "manual" });

    const reqId =
      new URL(startResp.headers.get("location") ?? "").searchParams.get("request") ?? "";

    const code = harness.approveRequest(reqId, "ada", ["music:read"]);

    const exchanged = await formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: EXECUTOR_CALLBACK,
      client_id,
    });

    const { access_token } = decodeTokens(await exchanged.json());

    harness.registerAccessInCore(keyIdOfToken(access_token), access_token);

    const crossDoor = await fetch(harness.guestMcpUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${access_token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });

    expect(crossDoor.status).toBe(401);
    expect(crossDoor.headers.get("www-authenticate")).toBe("Bearer");
  });

  it("rate-limits client registration and failed token requests", async () => {
    const harness = await start();

    const regResponses = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        fetch(`${harness.origin}${OAUTH_REGISTER_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.10" },
          body: JSON.stringify({
            client_name: `Client ${String(i)}`,
            token_endpoint_auth_method: "none",
            redirect_uris: [EXECUTOR_CALLBACK],
          }),
        }),
      ),
    );

    const regStatuses = regResponses.map((res) => res.status);

    expect(regStatuses).toContain(201);
    expect(regStatuses).toContain(429);

    const tokenResponses = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        formPost(
          `${harness.origin}${OAUTH_TOKEN_PATH}`,
          {
            grant_type: "authorization_code",
            code: `moc_req${String(i)}.aaaaaaaaaaaaaaaaaaaaaaaaaaaa`,
            code_verifier: "a".repeat(43),
            redirect_uri: EXECUTOR_CALLBACK,
            client_id: "mc_client1",
          },
          { "x-forwarded-for": "198.51.100.11" },
        ),
      ),
    );

    const tokenStatuses = tokenResponses.map((res) => res.status);

    expect(tokenStatuses).toContain(400);
    expect(tokenStatuses).toContain(429);
  });
});
