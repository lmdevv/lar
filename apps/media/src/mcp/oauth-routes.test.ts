import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { ApiKeyId, OAuthAuthRequestId, OAuthClientId } from "@lar-media/contracts/ids";
import {
  computeS256Challenge,
  OAUTH_AUTH_SERVER_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_PROTECTED_RESOURCE_MCP_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_REVOKE_PATH,
  OAUTH_TOKEN_PATH,
} from "@lar-media/contracts/mcp-oauth";
import { EpochMillis } from "@lar-media/contracts/units";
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
import { OAuthStore, OAuthStoreUnavailable } from "./oauth-store.ts";

const RING = `k1:${Buffer.alloc(32, 7).toString("base64url")}`;

const HOUSEHOLD = "http://household.test";

const GUEST_HOST = "localhost";

const EXECUTOR_CALLBACK = "http://127.0.0.1:41234/api/oauth/callback";

interface Harness {
  readonly origin: string;
  readonly guestOrigin: string;
  readonly mcpUrl: string;
  readonly guestMcpUrl: string;
  readonly core: FakeKeyCore.FakeKeyCore;
  readonly allowAgents: (internet: boolean) => void;
  readonly requestsRead: () => number;
  readonly stop: () => Promise<void>;
}

const running: Array<Harness> = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((harness) => harness.stop()));
});

const start = async (overrides: Partial<OAuthStore["Service"]> = {}): Promise<Harness> => {
  const scope = Scope.makeUnsafe();
  const fake = await Effect.runPromise(Scope.provide(FakeConvex.make, scope));
  const core = await Effect.runPromise(FakeKeyCore.make(fake, RING));
  let watched = false;
  let requestsRead = 0;
  const server = createServer();

  server.on("request", (request) => {
    request.once("end", () => {
      requestsRead += 1;
    });
  });

  // Convex owns the grant lifecycle. These fixtures pin the HTTP translation of its answers.
  const memoryStore = Layer.succeed(
    OAuthStore,
    OAuthStore.of({
      registerClient: (args) =>
        Effect.succeed({ ...args, outcome: "registered", clientId: OAuthClientId.make("client1") }),
      verifyClientRedirect: ({ redirectUri }) =>
        Effect.succeed({ valid: redirectUri === EXECUTOR_CALLBACK }),
      startAuth: () =>
        Effect.succeed({
          outcome: "created",
          requestId: OAuthAuthRequestId.make("req1"),
          expiresAt: EpochMillis.make(Date.now() + 600_000),
        }),
      exchangeCode: () => Effect.succeed({ outcome: "invalid_grant", description: "Invalid code" }),
      refreshGrant: () =>
        Effect.succeed({ outcome: "invalid_grant", description: "Invalid refresh token" }),
      revokeToken: () => Effect.succeed({ revoked: false }),
      ...overrides,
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
    Layer.provideMerge(NodeHttpServer.layer(() => server, { port: 0, host: "127.0.0.1" })),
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
    requestsRead: () => requestsRead,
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

describe("MCP OAuth routes", () => {
  it("advertises discovery, registers a public client and opens the household approval page", async () => {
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
  });

  it("shares one pending rotation between concurrent retries and sends later reuse to the core", async () => {
    const release = Promise.withResolvers<void>();
    let calls = 0;

    const harness = await start({
      refreshGrant: ({ clientId }) =>
        Effect.gen(function* () {
          if (clientId !== "mc_client1")
            return { outcome: "invalid_grant" as const, description: "Client mismatch" };

          calls += 1;

          if (calls > 1)
            return { outcome: "invalid_grant" as const, description: "Already rotated" };

          yield* Effect.promise(() => release.promise);

          return {
            outcome: "issued" as const,
            keyId: ApiKeyId.make("key1"),
            expiresIn: 900,
            scope: "mcp",
          };
        }),
    });

    const refresh = (clientId = "mc_client1", resource = `${HOUSEHOLD}/mcp`) =>
      formPost(`${harness.origin}${OAUTH_TOKEN_PATH}`, {
        grant_type: "refresh_token",
        refresh_token: "mor_key1.aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        client_id: clientId,
        resource,
      });

    const first = refresh();
    const second = refresh("mc_client1", `${HOUSEHOLD}/mcp/`);

    try {
      await expect.poll(harness.requestsRead).toBe(2);
      expect((await refresh("mc_other")).status).toBe(400);
    } finally {
      release.resolve();
    }

    const pair = await Promise.all([first, second]);

    expect(pair.map((response) => response.status)).toEqual([200, 200]);

    const tokens = await Promise.all(
      pair.map(async (response) => decodeTokens(await response.json())),
    );

    expect(tokens[0]).toEqual(tokens[1]);
    expect(tokens[0]?.refresh_token).toMatch(/^mor_key1\./u);
    expect(calls).toBe(1);
    expect((await refresh()).status).toBe(400);
    expect(calls).toBe(2);
  });

  it("releases a failed rotation and lets the client retry", async () => {
    let calls = 0;

    const harness = await start({
      refreshGrant: () => {
        calls += 1;

        return calls === 1
          ? Effect.fail(new OAuthStoreUnavailable({ reason: "Timeout" }))
          : Effect.succeed({
              outcome: "issued",
              keyId: ApiKeyId.make("key1"),
              expiresIn: 900,
              scope: "mcp",
            });
      },
    });

    const url = `${harness.origin}${OAUTH_TOKEN_PATH}`;

    const params = {
      grant_type: "refresh_token",
      refresh_token: "mor_key1.aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };

    const refresh = () => formPost(url, { ...params, client_id: "mc_client1" });

    expect((await formPost(url, params)).status).toBe(400);
    expect(
      (
        await formPost(url, {
          ...params,
          client_id: "mc_client1",
          resource: "https://other.example/mcp",
        })
      ).status,
    ).toBe(400);
    expect((await refresh()).status).toBe(503);
    expect((await refresh()).status).toBe(200);
  });

  it("sends a digest and client binding to revoke and accepts unknown tokens", async () => {
    const revoked: Array<unknown> = [];

    const harness = await start({
      revokeToken: (args) => {
        revoked.push(args);

        return Effect.succeed({ revoked: true });
      },
    });

    const revoke = (token: string) =>
      formPost(`${harness.origin}${OAUTH_REVOKE_PATH}`, { token, client_id: "mc_client1" });

    expect((await revoke("mor_key1.aaaaaaaaaaaaaaaaaaaaaaaaaaaa")).status).toBe(200);
    expect((await revoke("unknown")).status).toBe(200);
    expect(revoked).toEqual([
      {
        tokenKind: "refresh",
        keyId: "key1",
        clientId: "mc_client1",
        secretHash: createHash("sha256").update("a".repeat(28)).digest("hex"),
      },
    ]);
  });

  it("keeps an MCP session after an expired access token is replaced", async () => {
    const harness = await start();

    const issue = () => {
      const token = `moa_grant.${randomBytes(32).toString("base64url")}`;

      harness.core.registerOAuthAccess({
        token,
        userId: "ada",
        scopes: ["music:read"],
        door: "household",
        resource: `${HOUSEHOLD}/mcp`,
        expiresAt: Date.now() + 900_000,
      });

      return token;
    };

    const first = issue();
    const headers = { authorization: `Bearer ${first}` };

    const transport = new StreamableHTTPClientTransport(new URL(harness.mcpUrl), {
      requestInit: { headers },
    });

    const mcp = new Client({ name: "executor-test", version: "2.0.0-beta.90" });

    await mcp.connect(transport);
    const sessionId = transport.sessionId;
    const listed = await mcp.listTools();

    expect(sessionId).toBeTruthy();
    harness.core.expireOAuthAccess(first);
    await expect(mcp.listTools()).rejects.toMatchObject({ code: 401 });
    headers.authorization = `Bearer ${issue()}`;
    expect(await mcp.listTools()).toEqual(listed);
    expect(transport.sessionId).toBe(sessionId);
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

  it("rejects invalid client metadata and only sends authorization errors to registered callbacks", async () => {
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

    const access_token = `moa_grant.${randomBytes(32).toString("base64url")}`;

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
