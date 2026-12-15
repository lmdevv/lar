import { randomBytes } from "node:crypto";
import { join } from "node:path";

import {
  computeS256Challenge,
  OAUTH_AUTH_SERVER_METADATA_PATH,
  OAUTH_PROTECTED_RESOURCE_MCP_PATH,
} from "@lar-media/contracts/mcp-oauth";
import { toolsFor } from "@lar-media/tools/tools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Exit, Option, Schema, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeWorkDir, removeDir } from "../testing/core-host.ts";
import {
  core,
  eventually,
  issueServiceKey,
  personIn,
  runHost,
  startCoreServer,
} from "../testing/core-stack.ts";
import type { CoreServer, Person } from "../testing/core-stack.ts";

let scope: Scope.Closeable;

let workDir = "";

let admin: Person;

let server: CoreServer;

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

const SCOPES = ["admin", "music:read", "music:edit"] as const;

/** A key `admin` makes for an agent, named `name`, as `lar keys create` makes one. */
const keyFor = (name: string) =>
  run(admin.platform.core.auth.apiKeys.create({ name, scopes: [...SCOPES] }));

/** The live sessions of the admin's key named `name`, by the core's own list. */
const keySessions = async (name: string): Promise<number> => {
  const { page } = await run(
    admin.platform.core.auth.sessions.list({ paginationOpts: { numItems: 200, cursor: null } }),
  );

  return page.filter((session) => session.kind === "apiKey" && session.name === name).length;
};

const connect = async (baseUrl: string, key: string): Promise<Client> => {
  const client = new Client({ name: "lar-mcp-stack-test", version: "1.0.0" });

  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );

  return client;
};

const ToolText = Schema.Struct({
  content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })]),
  isError: Schema.optionalKey(Schema.Boolean),
});

/** A tool call's arguments, as JSON. */
type Arguments = { readonly [key: string]: Schema.Json };

const call = async (client: Client, name: string, args: Arguments = {}) => {
  const { content, isError } = Schema.decodeUnknownSync(ToolText)(
    await client.callTool({ name, arguments: args }),
  );

  return { text: content[0].text, isError: isError === true };
};

const Created = Schema.fromJsonString(Schema.Struct({ playlistId: Schema.String }));

const OAuthAsMeta = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  registration_endpoint: Schema.String,
  revocation_endpoint: Schema.String,
});

const OAuthRegistered = Schema.Struct({ client_id: Schema.String });

const OAuthTokens = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Finite,
  token_type: Schema.Literal("Bearer"),
  scope: Schema.String,
});

describe.skipIf(core === undefined)("/mcp on the core", () => {
  beforeAll(async () => {
    scope = await run(Scope.make());
    workDir = await makeWorkDir("media-mcp-");
    admin = await personIn(scope, "admin");

    server = await startCoreServer(scope, {
      serviceKey: await issueServiceKey(),
      libraryRoot: workDir,
      workDir: join(workDir, "server"),
    });
  }, 120_000);

  afterAll(async () => {
    await run(Scope.close(scope, Exit.void));
    await removeDir(workDir);
  }, 60_000);

  it("serves a key's tools as one core session across many calls and MCP sessions", async () => {
    const name = `agent-${crypto.randomUUID().slice(0, 8)}`;
    const { key, keyId } = await keyFor(name);
    const argument = `stack-${crypto.randomUUID()}`;

    expect(await keySessions(name)).toBe(0);

    const first = await connect(server.baseUrl, key);
    const clients = [first, ...(await Promise.all([2, 3].map(() => connect(server.baseUrl, key))))];
    const listed = (await first.listTools()).tools.map((tool) => tool.name);

    expect(listed).toEqual(
      toolsFor({ scopes: SCOPES, viaKey: true, door: "household" }).map((tool) => tool.name),
    );
    expect(listed).toContain("media_diagnostics_logs");
    expect(listed.some((tool) => tool.startsWith("movies_"))).toBe(false);

    const created = await call(first, "music_playlists_create", { name: argument });

    expect(created.isError, created.text).toBe(false);

    const lists = await Promise.all(
      clients.map((client) =>
        call(client, "music_playlists_list", { paginationOpts: { numItems: 50, cursor: null } }),
      ),
    );

    for (const list of lists) expect(list.text).toContain(argument);

    const { playlistId } = Schema.decodeSync(Created)(created.text);

    expect((await call(first, "music_playlists_remove", { playlistId })).isError).toBe(false);
    expect((await call(first, "music_playlists_remove", { playlistId })).isError).toBe(true);

    const logs = await call(first, "media_diagnostics_logs", { limit: 1000 });

    expect(logs.isError, logs.text).toBe(false);
    expect(await keySessions(name)).toBe(1);

    const secret = key.split(".")[1] ?? key;

    for (const text of [logs.text, ...server.logged()]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain(argument);
    }

    await run(admin.platform.core.auth.apiKeys.revoke({ keyId }));
    await expect(first.listTools()).rejects.toMatchObject({ code: 401 });
    expect(await keySessions(name)).toBe(0);

    await Promise.all(clients.map((client) => client.close()));
  }, 120_000);

  it("ends the key's core session when the server stops", async () => {
    const name = `agent-${crypto.randomUUID().slice(0, 8)}`;
    const { key } = await keyFor(name);
    const own = await run(Scope.make());

    const stopping = await startCoreServer(own, {
      serviceKey: await issueServiceKey(),
      libraryRoot: workDir,
      workDir: join(workDir, "stopping"),
    });

    const client = await connect(stopping.baseUrl, key);

    expect(
      (
        await call(client, "music_playlists_list", {
          paginationOpts: { numItems: 1, cursor: null },
        })
      ).isError,
    ).toBe(false);
    expect(await keySessions(name)).toBe(1);

    await run(Scope.close(own, Exit.void));

    expect(await keySessions(name)).toBe(0);
  }, 120_000);

  it("connects an OAuth MCP client end to end against the real core, rotates tokens, and revokes on a warm session", async () => {
    const callback = "http://127.0.0.1:41234/api/oauth/callback";
    const unauth = await opening(server.baseUrl, undefined);

    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${server.baseUrl}${OAUTH_PROTECTED_RESOURCE_MCP_PATH}"`,
    );

    const prm = await fetch(`${server.baseUrl}${OAUTH_PROTECTED_RESOURCE_MCP_PATH}`);

    expect(prm.status).toBe(200);

    const asMeta = Schema.decodeUnknownSync(OAuthAsMeta)(
      await (await fetch(`${server.baseUrl}${OAUTH_AUTH_SERVER_METADATA_PATH}`)).json(),
    );

    expect(asMeta.issuer).toBe(server.baseUrl);

    const regResp = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Executor",
        application_type: "native",
        token_endpoint_auth_method: "none",
        redirect_uris: ["http://127.0.0.1:54321/api/oauth/callback"],
      }),
    });

    expect(regResp.status).toBe(201);

    const { client_id: clientId } = Schema.decodeUnknownSync(OAuthRegistered)(await regResp.json());
    const verifier = randomBytes(32).toString("base64url");
    const challenge = await computeS256Challenge(verifier);
    const authorizeUrl = new URL(asMeta.authorization_endpoint);

    authorizeUrl.searchParams.set("client_id", clientId);
    authorizeUrl.searchParams.set("redirect_uri", callback);
    authorizeUrl.searchParams.set("response_type", "code");
    authorizeUrl.searchParams.set("scope", "mcp");
    authorizeUrl.searchParams.set("resource", `${server.baseUrl}/mcp`);
    authorizeUrl.searchParams.set("code_challenge", challenge);
    authorizeUrl.searchParams.set("code_challenge_method", "S256");
    authorizeUrl.searchParams.set("state", "stack-oauth-state");

    const authResp = await fetch(authorizeUrl, { redirect: "manual" });

    expect(authResp.status).toBe(302);

    const approveUrl = new URL(authResp.headers.get("location") ?? "");

    expect(approveUrl.pathname).toBe("/oauth/approve");

    const requestId = approveUrl.searchParams.get("request") ?? "";

    const approved = await run(
      admin.platform.core.auth.oauth.approve({ requestId, scopes: ["music:read"] }),
    );

    const returned = new URL(approved.redirectUrl);

    expect(returned.searchParams.get("state")).toBe("stack-oauth-state");

    const code = returned.searchParams.get("code") ?? "";

    const exchangedResp = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: callback,
        client_id: clientId,
        resource: `${server.baseUrl}/mcp`,
      }).toString(),
    });

    expect(exchangedResp.status).toBe(200);

    const tokens = Schema.decodeUnknownSync(OAuthTokens)(await exchangedResp.json());
    const headers = { authorization: `Bearer ${tokens.access_token}` };
    const mcp = new Client({ name: "lar-mcp-stack-test", version: "1.0.0" });

    const transport = new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/mcp`), {
      requestInit: { headers },
    });

    await mcp.connect(transport);
    const sessionId = transport.sessionId;

    expect(sessionId).toBeTruthy();
    const toolNames = (await mcp.listTools()).tools.map((tool) => tool.name);

    expect(toolNames).toContain("music_playlists_list");
    expect(toolNames).not.toContain("music_playlists_create");
    expect(toolNames).not.toContain("core_auth_oauth_approve");
    expect(
      (
        await call(mcp, "music_playlists_list", {
          paginationOpts: { numItems: 1, cursor: null },
        })
      ).isError,
    ).toBe(false);

    // Refresh rotates tokens and ends the old access token on the warm session.
    const refreshedResp = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token,
        client_id: clientId,
        resource: `${server.baseUrl}/mcp`,
      }).toString(),
    });

    expect(refreshedResp.status).toBe(200);

    const rotated = Schema.decodeUnknownSync(OAuthTokens)(await refreshedResp.json());

    await expect(mcp.listTools()).rejects.toMatchObject({ code: 401 });

    headers.authorization = `Bearer ${rotated.access_token}`;
    expect((await mcp.listTools()).tools.map((tool) => tool.name)).toEqual(toolNames);
    expect(transport.sessionId).toBe(sessionId);
    expect(
      (
        await call(mcp, "music_playlists_list", {
          paginationOpts: { numItems: 1, cursor: null },
        })
      ).isError,
    ).toBe(false);

    // Revoking from Lar's API keys ends the warm OAuth session immediately.
    const listed = await run(
      admin.platform.core.auth.apiKeys.list({ paginationOpts: { numItems: 50, cursor: null } }),
    );

    const oauthRow = listed.page.find((row) => row.kind === "oauth" && row.name === "Executor");

    expect(oauthRow).toBeDefined();

    if (oauthRow !== undefined) {
      await run(admin.platform.core.auth.apiKeys.revoke({ keyId: oauthRow.keyId }));
    }

    await expect(mcp.listTools()).rejects.toMatchObject({ code: 401 });

    await mcp.close();
  }, 120_000);
});

/** The guest address the guest-door server is told, and the core stores: this host's loopback name. */
const GUEST_URL = "http://localhost";

/** The headers every raw MCP POST sends. */
const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

/** A raw MCP `initialize` POST, as a client opens a session. */
const opening = (url: string, authorization: string | undefined) =>
  fetch(`${url}/mcp`, {
    method: "POST",
    headers: authorization === undefined ? MCP_HEADERS : { ...MCP_HEADERS, authorization },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "raw", version: "1.0.0" },
      },
    }),
  });

/** What a refusal answers, to compare one refusal with another. */
const refusalOf = async (response: Response) => ({
  status: response.status,
  challenge: response.headers.get("www-authenticate"),
  session: response.headers.get("mcp-session-id"),
  body: await response.text(),
});

/** Sets the core's guest address as the image's init does. */
const setAddress = (address: string | null) =>
  runHost("core/guests/access:setAddress", { address }, Schema.Null);

/** The HTTP status an MCP client's failed request carries. */
const statusOf = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.Finite }));

describe.skipIf(core === undefined)("/mcp at the guest door on the core", () => {
  let guestScope: Scope.Closeable;

  let guestDir = "";

  let owner: Person;

  let household = "";

  let guest = "";

  let addressBefore: string | null = null;

  const allowAgents = (internet: boolean) =>
    run(owner.platform.core.server.agents.configure({ internet }));

  /** Waits until the media service heard the setting, as the guest door's `/mcp` answers it. */
  const doorShows = (internet: boolean) =>
    eventually(`the guest door's /mcp ${internet ? "opens" : "shuts"}`, async () => {
      const status = (await opening(guest, undefined)).status;

      return (internet ? status === 401 : status === 404) ? Option.some(status) : Option.none();
    });

  const lastUsedOf = async (keyId: string) => {
    const { page } = await run(
      owner.platform.core.auth.apiKeys.list({ paginationOpts: { numItems: 200, cursor: null } }),
    );

    return page.find((key) => key.keyId === keyId)?.lastUsedAt;
  };

  const sessionsOf = async (name: string): Promise<number> => {
    const { page } = await run(
      owner.platform.core.auth.sessions.list({ paginationOpts: { numItems: 200, cursor: null } }),
    );

    return page.filter((session) => session.kind === "apiKey" && session.name === name).length;
  };

  const keyNamed = (name: string) =>
    run(owner.platform.core.auth.apiKeys.create({ name, scopes: [...SCOPES] }));

  const switchKey = (
    keyId: Parameters<Person["platform"]["core"]["auth"]["apiKeys"]["setInternet"]>[0]["keyId"],
    internet: boolean,
  ) => run(owner.platform.core.auth.apiKeys.setInternet({ keyId, internet }));

  const switchShows = async (keyId: string) => {
    const { page } = await run(
      owner.platform.core.auth.apiKeys.list({ paginationOpts: { numItems: 200, cursor: null } }),
    );

    return page.find((key) => key.keyId === keyId)?.internet;
  };

  beforeAll(async () => {
    guestScope = await run(Scope.make());
    guestDir = await makeWorkDir("media-mcp-guest-");
    owner = await personIn(guestScope, "admin");
    addressBefore = (await run(owner.platform.core.guests.status())).address;
    await setAddress(GUEST_URL);

    const started = await startCoreServer(guestScope, {
      serviceKey: await issueServiceKey(),
      libraryRoot: guestDir,
      workDir: join(guestDir, "server"),
      env: { LAR_GUEST_URL: GUEST_URL },
    });

    household = started.baseUrl;
    guest = started.baseUrl.replace("127.0.0.1", "localhost");
  }, 120_000);

  afterAll(async () => {
    await allowAgents(false);
    await setAddress(addressBefore);
    await run(Scope.close(guestScope, Exit.void));
    await removeDir(guestDir);
  }, 60_000);

  it("answers 404 until an admin lets agents in, then serves a switched-on key: a read, an add, a delete", async () => {
    const name = `internet-${crypto.randomUUID().slice(0, 8)}`;
    const { key, keyId } = await keyNamed(name);

    expect((await opening(guest, `Bearer ${key}`)).status).toBe(404);
    expect(await sessionsOf(name)).toBe(0);

    await allowAgents(true);
    await doorShows(true);
    await switchKey(keyId, true);

    const client = await connect(guest, key);
    const argument = `guest-${crypto.randomUUID()}`;
    const created = await call(client, "music_playlists_create", { name: argument });

    expect(created.isError, created.text).toBe(false);

    const listed = await call(client, "music_playlists_list", {
      paginationOpts: { numItems: 50, cursor: null },
    });

    expect(listed.text).toContain(argument);

    const { playlistId } = Schema.decodeSync(Created)(created.text);

    expect((await call(client, "music_playlists_remove", { playlistId })).isError).toBe(false);
    expect(await sessionsOf(name)).toBe(1);
    expect(await lastUsedOf(keyId)).not.toBeNull();

    await client.close();
    await run(owner.platform.core.auth.apiKeys.revoke({ keyId }));
  }, 120_000);

  it("refuses a key not switched to the internet as a made-up key: no session, no last use", async () => {
    await allowAgents(true);
    await doorShows(true);

    const name = `plain-${crypto.randomUUID().slice(0, 8)}`;
    const { key, keyId } = await keyNamed(name);

    const madeUp = await refusalOf(
      await opening(guest, `Bearer mk_${"x".repeat(8)}.${"y".repeat(24)}`),
    );

    expect(madeUp.status).toBe(401);
    expect(await refusalOf(await opening(guest, `Bearer ${key}`))).toEqual(madeUp);
    expect(await sessionsOf(name)).toBe(0);
    expect(await lastUsedOf(keyId)).toBeNull();

    // An entry the household's address opened serves the household alone.
    const atHome = await connect(household, key);

    expect(
      (
        await call(atHome, "music_playlists_list", {
          paginationOpts: { numItems: 1, cursor: null },
        })
      ).isError,
    ).toBe(false);
    expect(await refusalOf(await opening(guest, `Bearer ${key}`))).toEqual(madeUp);
    expect(await sessionsOf(name)).toBe(1);

    await atHome.close();
    await run(owner.platform.core.auth.apiKeys.revoke({ keyId }));
  }, 120_000);

  it("ends public use on the next request once the key or the setting is off, while the household's carries on", async () => {
    await allowAgents(true);
    await doorShows(true);

    const name = `switched-${crypto.randomUUID().slice(0, 8)}`;
    const { key, keyId } = await keyNamed(name);

    await switchKey(keyId, true);
    const atGuest = await connect(guest, key);
    const atHome = await connect(household, key);
    const listing = { paginationOpts: { numItems: 1, cursor: null } };

    expect((await call(atGuest, "music_playlists_list", listing)).isError).toBe(false);
    expect(await sessionsOf(name)).toBe(2);

    await switchKey(keyId, false);

    await expect(atGuest.listTools()).rejects.toMatchObject({ code: 401 });
    expect((await call(atHome, "music_playlists_list", listing)).isError).toBe(false);
    expect(await sessionsOf(name)).toBe(1);

    await switchKey(keyId, true);
    const again = await connect(guest, key);

    expect((await call(again, "music_playlists_list", listing)).isError).toBe(false);

    await allowAgents(false);

    // The core refuses the next request whether or not the media service heard yet, and once it
    // has, the door is shut.
    const refused = await again.listTools().then(() => Option.none(), statusOf);

    expect([401, 404]).toContain(Option.getOrUndefined(refused)?.code);
    await doorShows(false);
    expect((await call(atHome, "music_playlists_list", listing)).isError).toBe(false);

    // Off ended the key's switch: on again, the key stays off until its owner switches it again.
    await allowAgents(true);
    await doorShows(true);
    expect(await switchShows(keyId)).toBe(false);
    expect((await opening(guest, `Bearer ${key}`)).status).toBe(401);
    await switchKey(keyId, true);
    expect((await opening(guest, `Bearer ${key}`)).status).toBe(200);
    await allowAgents(false);

    await Promise.all([atGuest.close(), atHome.close(), again.close()]);
    await run(owner.platform.core.auth.apiKeys.revoke({ keyId }));
  }, 120_000);
});
