import { createServer, request as httpRequest } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { Reply } from "@lar-media/sdk/testing/fake-convex";
import { toolsFor, toolTable } from "@lar-media/tools/tools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Redacted,
  References,
  Schema,
  Scope,
  Tracer,
} from "effect";
import { HttpServer } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";

import * as Hardening from "../http/hardening.ts";
import { cors, serve } from "../http/http-server.ts";
import * as RateLimit from "../http/rate-limit.ts";
import * as SignInPasses from "../http/sign-in-passes.ts";
import * as FakeKeyCore from "../testing/fake-key-core.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as McpRoute from "./mcp-route.ts";

const RING = `k1:${Buffer.alloc(32, 7).toString("base64url")}`;

/** Pass keys other than the media service's, as a core with a wrong `LAR_TICKET_KEYS` holds. */
const OTHER_RING = `k1:${Buffer.alloc(32, 9).toString("base64url")}`;

/** The household's address, which a browser on it names as its `Origin`. */
const HOUSEHOLD = "http://household.test";

const GUEST_HOST = "guest.test";

const MUSIC = ["music:read", "music:play", "music:edit"];

const MOVIES = ["movies:read", "movies:play"];

/** A media service serving `/mcp` on a fake core, with what it logs and traces. */
interface Harness {
  readonly url: string;
  readonly core: FakeKeyCore.FakeKeyCore;
  readonly fake: FakeConvex.FakeConvex;
  readonly logs: Array<string>;
  readonly spans: Array<Tracer.NativeSpan>;
  readonly stop: () => Promise<void>;
}

const running: Array<Harness> = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((harness) => harness.stop()));
});

/** What a harness changes from the household's own setup. */
interface Setup {
  /** The pass keys the core checks passes with; the media service signs with `RING`. */
  readonly coreRing?: string;
  readonly callTimeout?: Duration.Duration;
}

/**
 * Starts the media service's HTTP stack, as `http-server.ts` serves it, with `/mcp` on a fake core,
 * on a free local port.
 */
const start = async (setup: Setup = {}): Promise<Harness> => {
  const scope = Scope.makeUnsafe();
  const fake = await Effect.runPromise(Scope.provide(FakeConvex.make, scope));
  const core = await Effect.runPromise(FakeKeyCore.make(fake, setup.coreRing ?? RING));
  const logs: Array<string> = [];
  const spans: Array<Tracer.NativeSpan> = [];

  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);

      spans.push(span);

      return span;
    },
  });

  const config = testConfigLayer({
    LAR_BASE_URL: HOUSEHOLD,
    LAR_GUEST_URL: `http://${GUEST_HOST}`,
    LOG_LEVEL: "debug",
  });

  const app = serve(
    Layer.mergeAll(
      McpRoute.layer({ coreUrl: fake.url, callTimeout: setup.callTimeout }),
      Hardening.layer,
      RateLimit.layer,
      cors,
    ),
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
    Layer.provide(SignInPasses.layer(Redacted.make(RING)).pipe(Layer.orDie)),
    Layer.provide(config),
    Layer.provide(
      Layer.mergeAll(
        Logger.layer([Logger.map(Logger.formatJson, (line) => logs.push(line))], {
          mergeWithExisting: false,
        }),
        Layer.succeed(References.MinimumLogLevel, "Trace"),
        Layer.succeed(Tracer.Tracer, tracer),
      ),
    ),
  );

  const built = await Effect.runPromise(Layer.buildWithScope(app, scope));
  const address = HttpServer.formatAddress(Context.get(built, HttpServer.HttpServer).address);

  const harness: Harness = {
    url: `${address}${McpRoute.MCP_PATH}`,
    core,
    fake,
    logs,
    spans,
    stop: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };

  running.push(harness);

  return harness;
};

/** The official MCP client connected to `url` with `key` as its bearer token. */
const connect = async (url: string, key: string): Promise<Client> => {
  const client = new Client({ name: "lar-mcp-route-test", version: "1.0.0" });

  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    }),
  );

  return client;
};

const ToolText = Schema.Struct({
  content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })]),
  isError: Schema.optionalKey(Schema.Boolean),
});

const JsonText = Schema.fromJsonString(Schema.Json);

/** A tool call's arguments, as JSON. */
type Arguments = { readonly [key: string]: Schema.Json };

/** A tool call's one text block, parsed, and whether it is an error. */
const call = async (client: Client, name: string, args: Arguments = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const { content, isError } = Schema.decodeUnknownSync(ToolText)(result);

  return { json: Schema.decodeSync(JsonText)(content[0].text), isError: isError === true };
};

const toolNames = async (client: Client): Promise<ReadonlyArray<string>> =>
  (await client.listTools()).tools.map((tool) => tool.name);

const PlaylistPage = Schema.Struct({
  page: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
});

const playlistNames = async (client: Client): Promise<ReadonlyArray<string>> => {
  const { json } = await call(client, "music_playlists_list", {
    paginationOpts: { numItems: 50, cursor: null },
  });

  return Schema.decodeUnknownSync(PlaylistPage)(json).page.map((playlist) => playlist.name);
};

const initialize = (protocolVersion: string) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion, capabilities: {}, clientInfo: { name: "raw", version: "1.0.0" } },
});

const listTools = { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} };

/** A well-formed bearer for a key the core never issued. */
const wrongKey = (n: number) => `Bearer mk_wrong${String(n)}.abcdefghijklmnopqrstuvwxyz`;

/** `step` for each index below `count`, each after the one before finished. */
const inSequence = <A>(count: number, step: (index: number) => Promise<A>) =>
  Effect.runPromise(
    Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
      (index) => Effect.promise(() => step(index)),
    ),
  );

/** A raw MCP POST to `url`, as a client sends one. */
const post = (url: string, headers: Record<string, string>, body: Schema.Json) =>
  fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body),
  });

const Message = Schema.fromJsonString(
  Schema.Struct({ result: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)) }),
);

/** The JSON-RPC message an MCP answer carries, as JSON or as one server-sent event. */
const messageOf = async (response: Response) => {
  const text = await response.text();

  const json =
    response.headers.get("content-type")?.startsWith("text/event-stream") === true
      ? (text.split("\n").find((line) => line.startsWith("data: ")) ?? "").slice(6)
      : text;

  return Schema.decodeSync(Message)(json);
};

/** `body` POSTed to the media service's `/mcp` at `hostHeader`, with Node's own client. */
const postWithHost = (url: string, hostHeader: string, key: string) =>
  new Promise<number>((resolve, reject) => {
    const target = new URL(url);
    const body = JSON.stringify(initialize("2025-11-25"));

    const sent = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: "POST",
        headers: {
          host: hostHeader,
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(body)),
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${key}`,
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );

    sent.on("error", reject);
    sent.end(body);
  });

const signIns = async (harness: Harness) =>
  (await Effect.runPromise(harness.fake.requestsTo("auth:signIn"))).filter((request) =>
    JSON.stringify(request.args).includes('"provider"'),
  ).length;

describe("/mcp", () => {
  it("serves a key's own tools: a read, an add, a delete, and a refused call as isError", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const client = await connect(harness.url, key);

    const listed = await toolNames(client);

    expect(listed).toEqual(toolsFor({ scopes: MUSIC, viaKey: true }).map((tool) => tool.name));
    expect(listed).toContain("music_playlists_create");
    expect(
      listed.filter((name) => !name.startsWith("music_") && !name.startsWith("core_")),
    ).toEqual([]);

    for (const tool of toolsFor({ scopes: MUSIC, viaKey: true })) {
      expect(tool.refusesKeys, tool.name).toBe(false);
      expect(["public", "signed-in", ...MUSIC], tool.name).toContain(tool.scope);
    }

    expect(await playlistNames(client)).toEqual([]);

    const created = await call(client, "music_playlists_create", { name: "Road trip" });

    expect(created.isError).toBe(false);
    expect(harness.core.playlistsOf("ada")).toEqual(["Road trip"]);
    expect(await playlistNames(client)).toEqual(["Road trip"]);

    const { playlistId } = Schema.decodeUnknownSync(Schema.Struct({ playlistId: Schema.String }))(
      created.json,
    );

    expect((await call(client, "music_playlists_remove", { playlistId })).isError).toBe(false);
    expect(harness.core.playlistsOf("ada")).toEqual([]);

    expect(await call(client, "music_playlists_remove", { playlistId })).toEqual({
      isError: true,
      json: { error: { code: "not_found", message: "No such playlist" } },
    });

    // A tool the key may not run is not there, so calling it answers as an unknown tool does.
    const movies = toolTable().find((tool) => tool.scope === "movies:read")?.name ?? "";

    expect(movies).not.toBe("");
    await expect(client.callTool({ name: movies, arguments: {} })).rejects.toMatchObject({
      code: -32602,
    });

    await client.close();
  });

  it("speaks the 2025-06-18 revision too", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);

    const opened = await post(
      harness.url,
      { authorization: `Bearer ${key}` },
      initialize("2025-06-18"),
    );

    expect(opened.status).toBe(200);
    expect((await messageOf(opened)).result?.["protocolVersion"]).toBe("2025-06-18");

    const sessionId = opened.headers.get("mcp-session-id") ?? "";
    const client = new Client({ name: "lar-mcp-route-test", version: "1.0.0" });

    const transport = new StreamableHTTPClientTransport(new URL(harness.url), {
      sessionId,
      requestInit: { headers: { authorization: `Bearer ${key}` } },
    });

    await client.connect(transport);
    transport.setProtocolVersion("2025-06-18");

    expect(await toolNames(client)).toContain("music_playlists_list");
    expect((await call(client, "music_playlists_create", { name: "Old" })).isError).toBe(false);
    expect(harness.core.playlistsOf("ada")).toEqual(["Old"]);

    await client.close();
  });

  it("redeems a key once for many calls and MCP sessions, renews its token, and ends it on stop", async () => {
    const harness = await start();

    harness.core.setTokenLifetime(30_000);
    const key = harness.core.issue("ada", MUSIC);
    const clients = await Promise.all([1, 2, 3].map(() => connect(harness.url, key)));

    await Promise.all(clients.flatMap((client) => [1, 2, 3, 4].map(() => playlistNames(client))));

    expect(await signIns(harness)).toBe(1);
    expect(harness.core.liveSessionsOf(key)).toHaveLength(1);
    expect(harness.core.refreshes()).toBeGreaterThan(0);

    await Promise.all(clients.map((client) => client.close()));
    await harness.stop();

    expect(harness.core.liveSessionsOf(key)).toEqual([]);
    expect(harness.core.sessions()).toHaveLength(1);
  });

  it("answers every key it cannot use with one 401 before any MCP dispatch", async () => {
    const harness = await start();
    const revoked = harness.core.issue("ada", MUSIC);
    const expired = harness.core.issue("ada", MUSIC);
    const working = harness.core.issue("ada", MUSIC);

    harness.core.revoke(revoked);
    harness.core.revoke(expired);

    const bearers = [
      undefined,
      "Basic YWRhOnB3",
      "Bearer ",
      "Bearer not-a-key",
      `Bearer ${FakeConvex.jwtExpiringAt(Date.now() + 60_000, "ada|session-1")}`,
      wrongKey(0),
      `Bearer ${revoked}`,
      `Bearer ${expired}`,
      // The core takes a key's prefix and row id in lowercase only, so this one costs no try.
      `Bearer ${working.replace("mk_", "MK_")}`,
    ];

    const answers = await Promise.all(
      bearers.map(async (authorization) => {
        const response = await post(
          harness.url,
          authorization === undefined ? {} : { authorization },
          initialize("2025-11-25"),
        );

        return {
          status: response.status,
          challenge: response.headers.get("www-authenticate"),
          session: response.headers.get("mcp-session-id"),
          body: await response.text(),
        };
      }),
    );

    for (const answer of answers) {
      expect(answer).toEqual({
        status: 401,
        challenge: "Bearer",
        session: null,
        body: answers[0]?.body,
      });
    }

    expect(await signIns(harness)).toBe(3);

    // The scheme's name is the one part in any case.
    const lowercase = await post(
      harness.url,
      { authorization: `bEaReR ${working}` },
      initialize("2025-11-25"),
    );

    expect(lowercase.status).toBe(200);
    expect(await signIns(harness)).toBe(4);
  });

  it("answers GET with 405, as it offers no stream of its own", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);

    const response = await fetch(harness.url, {
      headers: { authorization: `Bearer ${key}`, accept: "text/event-stream" },
    });

    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("POST, DELETE");
  });

  it("answers 401 on the request after a key is revoked, never its tool list", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const client = await connect(harness.url, key);

    expect(await toolNames(client)).toContain("music_playlists_list");

    harness.core.revoke(key);

    await expect(client.listTools()).rejects.toMatchObject({ code: 401 });

    const again = await post(
      harness.url,
      { authorization: `Bearer ${key}` },
      initialize("2025-11-25"),
    );

    expect(again.status).toBe(401);
    await client.close();
  });

  it("redeems the key again when the core ended its session for the cap of 100", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const client = await connect(harness.url, key);

    for (let crashed = 0; crashed < FakeKeyCore.KEY_SESSIONS_MAX; crashed += 1) {
      harness.core.openElsewhere(key);
    }

    // The new entry is a new MCP server, so the client's session is gone and it opens another.
    await expect(playlistNames(client)).rejects.toMatchObject({ code: 404 });
    expect(await signIns(harness)).toBe(2);
    expect(harness.core.liveSessionsOf(key)).toHaveLength(FakeKeyCore.KEY_SESSIONS_MAX);

    const again = await connect(harness.url, key);

    expect(await playlistNames(again)).toEqual([]);
    expect(await signIns(harness)).toBe(2);

    await Promise.all([client.close(), again.close()]);
  });

  it("refuses a browser on another origin with 403 and serves the household's own", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const headers = { authorization: `Bearer ${key}` };

    const foreign = await post(
      harness.url,
      { ...headers, origin: "http://evil.test" },
      initialize("2025-11-25"),
    );

    expect(foreign.status).toBe(403);
    expect(await signIns(harness)).toBe(0);

    const own = await post(
      harness.url,
      { ...headers, origin: HOUSEHOLD },
      initialize("2025-11-25"),
    );

    expect(own.status).toBe(200);
  });

  it("answers 404 at the guest door", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);

    expect(await postWithHost(harness.url, GUEST_HOST, key)).toBe(404);
    expect(await postWithHost(harness.url, `${GUEST_HOST}:443`, key)).toBe(404);
    expect(await signIns(harness)).toBe(0);
    expect(await postWithHost(harness.url, "household.test", key)).toBe(200);
  });

  it("limits failed redemptions per client address, as the sign-in boundary resolves it", async () => {
    const harness = await start();
    const working = harness.core.issue("ada", MUSIC);
    const client = await connect(harness.url, working);

    // Sent at once: each guess is counted before the core answers it.
    const guesses = await Promise.all(
      Array.from({ length: 11 }, (_, attempt) =>
        post(harness.url, { authorization: wrongKey(attempt) }, listTools),
      ),
    );

    expect(guesses.map((response) => response.status).toSorted((a, b) => a - b)).toEqual([
      ...Array.from({ length: 10 }, () => 401),
      429,
    ]);

    for (const response of guesses.filter((guess) => guess.status === 429)) {
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    }

    const elsewhere = await post(
      harness.url,
      { authorization: wrongKey(99), "x-forwarded-for": "203.0.113.9" },
      listTools,
    );

    expect(elsewhere.status).toBe(401);

    // A key whose entry is open makes no redemption, so a limited address keeps using it.
    expect(await toolNames(client)).toContain("music_playlists_list");

    expect(new Set(harness.core.passAddresses())).toEqual(
      new Set([
        FakeKeyCore.addressDigestOf("127.0.0.1"),
        FakeKeyCore.addressDigestOf("203.0.113.9"),
      ]),
    );

    await client.close();
  });

  it("keeps two people's keys apart under concurrent use, sessions included", async () => {
    const harness = await start();
    const ada = harness.core.issue("ada", MUSIC);
    const bo = harness.core.issue("bo", [...MOVIES, "music:read", "music:edit"]);
    const adaTools = toolsFor({ scopes: MUSIC, viaKey: true }).map((tool) => tool.name);

    const boTools = toolsFor({ scopes: [...MOVIES, "music:read", "music:edit"], viaKey: true }).map(
      (tool) => tool.name,
    );

    expect(adaTools).not.toEqual(boTools);

    const rounds = await Promise.all(
      Array.from({ length: 12 }, async (_, round) => {
        const [adaClient, boClient] = await Promise.all([
          connect(harness.url, ada),
          connect(harness.url, bo),
        ]);

        await Promise.all([
          call(adaClient, "music_playlists_create", { name: `ada-${String(round)}` }),
          call(boClient, "music_playlists_create", { name: `bo-${String(round)}` }),
        ]);

        const seen = await Promise.all([
          toolNames(adaClient),
          toolNames(boClient),
          playlistNames(adaClient),
          playlistNames(boClient),
        ]);

        await Promise.all([adaClient.close(), boClient.close()]);

        return seen;
      }),
    );

    for (const [adaListed, boListed, adaLists, boLists] of rounds) {
      expect(adaListed).toEqual(adaTools);
      expect(boListed).toEqual(boTools);
      expect(adaLists.every((name) => name.startsWith("ada-"))).toBe(true);
      expect(boLists.every((name) => name.startsWith("bo-"))).toBe(true);
    }

    expect(harness.core.playlistsOf("ada")).toHaveLength(12);
    expect(harness.core.playlistsOf("bo")).toHaveLength(12);

    const adaOpened = await post(
      harness.url,
      { authorization: `Bearer ${ada}` },
      initialize("2025-11-25"),
    );

    const adaSession = adaOpened.headers.get("mcp-session-id") ?? "";

    const borrowed = await post(
      harness.url,
      {
        authorization: `Bearer ${bo}`,
        "mcp-session-id": adaSession,
        "mcp-protocol-version": "2025-11-25",
      },
      listTools,
    );

    expect(borrowed.status).toBe(404);

    const own = await post(
      harness.url,
      {
        authorization: `Bearer ${ada}`,
        "mcp-session-id": adaSession,
        "mcp-protocol-version": "2025-11-25",
      },
      listTools,
    );

    expect(own.status).toBe(200);
  });

  it("ends a key's least recently used MCP session past 16", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const headers = { authorization: `Bearer ${key}` };

    const sessionIds = await inSequence(McpRoute.SESSIONS_PER_KEY + 1, async () => {
      const response = await post(harness.url, headers, initialize("2025-11-25"));

      return response.headers.get("mcp-session-id") ?? "";
    });

    const listWith = (sessionId: string) =>
      post(
        harness.url,
        { ...headers, "mcp-session-id": sessionId, "mcp-protocol-version": "2025-11-25" },
        listTools,
      );

    await expect.poll(async () => (await listWith(sessionIds[0] ?? "")).status).toBe(404);
    expect((await listWith(sessionIds[1] ?? "")).status).toBe(200);
    expect((await listWith(sessionIds.at(-1) ?? "")).status).toBe(200);
  });

  it("lets a client open a new session after its key's entry was evicted", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const first = await connect(harness.url, key);

    expect(await playlistNames(first)).toEqual([]);

    // One after another, as the address's sign-in budget admits them.
    const opened = await inSequence(McpRoute.KEYS_MAX, async (other) => {
      const otherKey = harness.core.issue(`person-${String(other)}`, MUSIC);

      return (
        await post(harness.url, { authorization: `Bearer ${otherKey}` }, initialize("2025-11-25"))
      ).status;
    });

    expect(new Set(opened)).toEqual(new Set([200]));

    await expect.poll(() => harness.core.liveSessionsOf(key).length).toBe(0);
    await expect(first.listTools()).rejects.toMatchObject({ code: 404 });

    const again = await connect(harness.url, key);

    expect(await playlistNames(again)).toEqual([]);
    expect(harness.core.liveSessionsOf(key)).toHaveLength(1);

    await Promise.all([first.close(), again.close()]);
  });

  it("closes no working key's entry for keys the core refuses, with every entry taken", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const first = await connect(harness.url, key);

    expect(await playlistNames(first)).toEqual([]);

    const opened = await inSequence(McpRoute.KEYS_MAX - 1, async (other) => {
      const otherKey = harness.core.issue(`person-${String(other)}`, MUSIC);

      return (
        await post(harness.url, { authorization: `Bearer ${otherKey}` }, initialize("2025-11-25"))
      ).status;
    });

    expect(new Set(opened)).toEqual(new Set([200]));

    // Sent at once, past the address's budget: refused keys, then a limited one.
    const guesses = await Promise.all(
      Array.from({ length: 12 }, (_, attempt) =>
        post(harness.url, { authorization: wrongKey(attempt) }, initialize("2025-11-25")),
      ),
    );

    expect(new Set(guesses.map((response) => response.status))).toEqual(new Set([401, 429]));
    expect(await playlistNames(first)).toEqual([]);
    expect(harness.core.liveSessionsOf(key)).toHaveLength(1);
    expect(harness.core.sessions().filter((session) => session.live)).toHaveLength(
      McpRoute.KEYS_MAX,
    );

    await first.close();
  });

  it("answers the key past the capacity at once while the core never answers a sign-out", async () => {
    const harness = await start();

    const opened = await inSequence(McpRoute.KEYS_MAX, async (person) => {
      const key = harness.core.issue(`person-${String(person)}`, MUSIC);

      return (await post(harness.url, { authorization: `Bearer ${key}` }, initialize("2025-11-25")))
        .status;
    });

    expect(new Set(opened)).toEqual(new Set([200]));

    // The entry the next key closes signs its session out, which the core never answers.
    await Effect.runPromise(harness.fake.handle("core/auth/sessions:revoke", () => Effect.never));

    const started = performance.now();
    const next = harness.core.issue("next", MUSIC);

    const answered = await post(
      harness.url,
      { authorization: `Bearer ${next}` },
      initialize("2025-11-25"),
    );

    expect(answered.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 30_000);

  it("stops within its 2 s closing time while the core never answers a sign-out", async () => {
    const harness = await start();

    const clients = await Promise.all(
      ["ada", "bo", "cy"].map((person) => connect(harness.url, harness.core.issue(person, MUSIC))),
    );

    await Promise.all(clients.map(playlistNames));
    await Effect.runPromise(harness.fake.handle("core/auth/sessions:revoke", () => Effect.never));
    await Promise.all(clients.map((client) => client.close()));

    const started = performance.now();

    await harness.stop();

    expect(performance.now() - started).toBeLessThan(3000);
  }, 30_000);

  it("answers a tool call past its limit as failed with the code timeout, and serves the next", async () => {
    const harness = await start({ callTimeout: Duration.millis(300) });
    const client = await connect(harness.url, harness.core.issue("ada", MUSIC));

    await Effect.runPromise(harness.fake.handle("music/playlists:create", () => Effect.never));

    const started = performance.now();
    const timedOut = await call(client, "music_playlists_create", { name: "Never" });

    expect(performance.now() - started).toBeLessThan(2000);

    expect(timedOut).toMatchObject({
      isError: true,
      json: { error: { code: "timeout" } },
    });

    // The request ended with its call, so the key's entry and MCP session serve the next one.
    expect(await playlistNames(client)).toEqual([]);

    await client.close();
  });

  it("refuses a service principal's key like any other bad key: 401, signed out, and charged", async () => {
    const harness = await start();
    const service = harness.core.issueService("media-service");

    const statuses = await inSequence(11, async () => {
      const response = await post(
        harness.url,
        { authorization: `Bearer ${service}` },
        initialize("2025-11-25"),
      );

      return response.status;
    });

    expect(statuses).toEqual([...Array.from({ length: 10 }, () => 401), 429]);
    expect(await signIns(harness)).toBe(10);
    await expect.poll(() => harness.core.liveSessionsOf(service)).toEqual([]);
  });

  it("answers 503, refunded, and signs out when the core does not describe a redeemed session", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);

    await Effect.runPromise(harness.fake.reply("core/auth/sessions:current", Reply.Drop()));

    const statuses = await inSequence(12, async () => {
      const response = await post(
        harness.url,
        { authorization: `Bearer ${key}` },
        initialize("2025-11-25"),
      );

      return response.status;
    });

    expect(statuses).toEqual(Array.from({ length: 12 }, () => 503));
    expect(await signIns(harness)).toBe(12);
    await expect.poll(() => harness.core.liveSessionsOf(key)).toEqual([]);
  });

  it("answers 503, refunded, when the core refuses the server's pass", async () => {
    // A core whose LAR_TICKET_KEYS differ from the media service's: every sign-in fails closed.
    const harness = await start({ coreRing: OTHER_RING });
    const key = harness.core.issue("ada", MUSIC);

    const statuses = await inSequence(12, async () => {
      const response = await post(
        harness.url,
        { authorization: `Bearer ${key}` },
        initialize("2025-11-25"),
      );

      return response.status;
    });

    expect(statuses).toEqual(Array.from({ length: 12 }, () => 503));
    expect(await signIns(harness)).toBe(12);
    expect(harness.core.sessions()).toEqual([]);
  });

  it("redeems again when a person's access narrows, listing the narrower tools", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const client = await connect(harness.url, key);

    expect(await toolNames(client)).toEqual(
      toolsFor({ scopes: MUSIC, viaKey: true }).map((tool) => tool.name),
    );

    harness.core.narrowAccess("ada", ["music:read"]);

    // The narrower session gets a new MCP server, which does not know the old MCP session.
    await expect(client.listTools()).rejects.toMatchObject({ code: 404 });
    expect(await signIns(harness)).toBe(2);

    const again = await connect(harness.url, key);
    const narrower = toolsFor({ scopes: ["music:read"], viaKey: true }).map((tool) => tool.name);

    expect(await toolNames(again)).toEqual(narrower);
    expect(narrower).not.toContain("music_playlists_create");
    await expect.poll(() => harness.core.liveSessionsOf(key)).toHaveLength(1);

    await Promise.all([client.close(), again.close()]);
  });

  it("answers 503 while the core does not answer, without counting against the address", async () => {
    const harness = await start();

    await Effect.runPromise(harness.fake.reply("auth:signIn", Reply.Drop()));

    const statuses = await inSequence(12, async (attempt) => {
      const response = await post(
        harness.url,
        { authorization: `Bearer mk_row${String(attempt)}.abcdefghijklmnopqrstuvwxyz` },
        listTools,
      );

      return response.status;
    });

    expect(statuses).toEqual(Array.from({ length: 12 }, () => 503));
  });

  it("refuses a body over 128 KiB before reading it", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);

    const response = await post(
      harness.url,
      { authorization: `Bearer ${key}` },
      {
        ...initialize("2025-11-25"),
        padding: "x".repeat(130 * 1024),
      },
    );

    expect(response.status).toBe(413);
    expect(await signIns(harness)).toBe(0);
  });

  it("logs, traces, and answers nothing secret: no key, token, header, or tool argument", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const argument = "the-argument-0f3b9c";
    const client = await connect(harness.url, key);

    await call(client, "music_playlists_create", { name: argument });
    await call(client, "music_playlists_remove", { playlistId: argument });

    const refusals = await Promise.all([
      post(harness.url, { authorization: wrongKey(0) }, listTools),
      post(harness.url, { authorization: `Bearer ${key}`, origin: "http://evil.test" }, listTools),
    ]);

    const bodies = await Promise.all(refusals.map((response) => response.text()));

    harness.core.revoke(key);
    await expect(client.listTools()).rejects.toMatchObject({ code: 401 });
    await client.close();
    await harness.stop();

    const secrets = [key, key.split(".")[1] ?? key, ...harness.core.secretsHandedOut()];

    const traced = harness.spans.map((span) =>
      JSON.stringify({ name: span.name, attributes: [...span.attributes] }),
    );

    expect(harness.logs.length).toBeGreaterThan(0);
    expect(traced.some((span) => span.includes("Mcp.request"))).toBe(true);

    for (const text of [...harness.logs, ...traced, ...bodies]) {
      for (const secret of secrets) expect(text).not.toContain(secret);
      expect(text).not.toContain(argument);
    }
  });
});
