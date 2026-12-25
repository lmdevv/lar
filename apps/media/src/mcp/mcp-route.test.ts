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
import { FetchHttpClient, HttpServer } from "effect/http";
import { addressBudgets } from "@lar-media/contracts/rate-limit";
import { SIGN_IN_PATH } from "@lar-media/contracts/sign-in";
import { afterEach, describe, expect, it } from "vitest";

import * as Hardening from "../http/hardening.ts";
import { cors, serve } from "../http/http-server.ts";
import * as RateLimit from "../http/rate-limit.ts";
import * as SignInBoundary from "../http/sign-in-boundary.ts";
import * as SignInPasses from "../http/sign-in-passes.ts";
import * as FakeKeyCore from "../testing/fake-key-core.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { InternetAgents } from "./internet-agents.ts";
import * as McpRoute from "./mcp-route.ts";

const RING = `k1:${Buffer.alloc(32, 7).toString("base64url")}`;

/** Pass keys other than the media service's, as a core with a wrong `LAR_TICKET_KEYS` holds. */
const OTHER_RING = `k1:${Buffer.alloc(32, 9).toString("base64url")}`;

/** The household's address, which a browser on it names as its `Origin`. */
const HOUSEHOLD = "http://household.test";

/** The guest address's host. The harness listens on loopback, so `localhost` reaches it there. */
const GUEST_HOST = "localhost";

const MUSIC = ["music:read", "music:play", "music:edit"];

const MOVIES = ["movies:read", "movies:play"];

/** A media service serving `/mcp` on a fake core, with what it logs and traces. */
interface Harness {
  /** `/mcp` at the household's door. */
  readonly url: string;
  /** `/mcp` at the guest door. */
  readonly guestUrl: string;
  /** The sign-in boundary, which shares `/mcp`'s sign-in budget. */
  readonly signInUrl: string;
  /**
   * Sets the admin's setting on the core and, unless `watched` is false, in what the media service
   * last heard of it, which decides the guest door's 404.
   */
  readonly allowAgents: (internet: boolean, options?: { readonly watched?: boolean }) => void;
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
  let watched = false;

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

  const agents = Layer.succeed(
    InternetAgents,
    InternetAgents.of({ allowed: Effect.sync(() => watched) }),
  );

  const app = serve(
    Layer.mergeAll(
      McpRoute.layer({ coreUrl: fake.url, callTimeout: setup.callTimeout }),
      SignInBoundary.layer({ coreUrl: fake.url, atGuestDoor: () => false }),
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
        FetchHttpClient.layer,
      ),
    ),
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
    guestUrl: `${address.replace("127.0.0.1", GUEST_HOST)}${McpRoute.MCP_PATH}`,
    signInUrl: `${address}${SIGN_IN_PATH}`,
    allowAgents: (internet, options = {}) => {
      core.allowAgents(internet);

      if (options.watched !== false) watched = internet;
    },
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

/**
 * Answers from `step(0)`, `step(1)`, and on, each after the one before, until one answers 429 or
 * `limit` answers came back: the statuses before it, and the 429 if one came.
 */
const untilLimited = async (
  limit: number,
  step: (index: number) => Promise<Response>,
  served: ReadonlyArray<number> = [],
): Promise<{ readonly served: ReadonlyArray<number>; readonly limited: Response | undefined }> => {
  if (served.length >= limit) return { served, limited: undefined };

  const response = await step(served.length);

  return response.status === 429
    ? { served, limited: response }
    : untilLimited(limit, step, [...served, response.status]);
};

/**
 * The most whole tries a token bucket refilling `perSecond` gains between `since` (ms) and now. A
 * bucket that is full when first used at or after `since` admits at most its burst plus this many
 * requests by now, however slowly they ran.
 */
const refilledSince = (since: number, perSecond: number): number =>
  Math.floor(((Date.now() - since) / 1000) * perSecond);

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

/** An `initialize` request to `url` with `bearer` as its key. */
const opening = (url: string, bearer: string) =>
  post(url, { authorization: `Bearer ${bearer}` }, initialize("2025-11-25"));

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

/** What a raw exchange answered: its status, headers, and body. */
interface RawAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
  readonly body: string;
}

/**
 * `method` sent to the media service at `url` exactly as written, with Node's own client on a
 * socket of its own, with `headers` and the body `chunks`, which go out chunked unless `headers`
 * declare a length. `path` is the request line's path, sent as written, `url`'s by default.
 */
const exchange = (
  url: string,
  method: string,
  headers: Record<string, string>,
  chunks: ReadonlyArray<string> = [],
  path?: string,
) =>
  new Promise<RawAnswer>((resolve, reject) => {
    const target = new URL(url);

    const sent = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: path ?? target.pathname,
        method,
        headers,
        agent: false,
      },
      (response) => {
        let body = "";

        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          body += chunk;
        });
        response.on("end", () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body });
        });
      },
    );

    sent.on("error", reject);

    for (const chunk of chunks) sent.write(chunk);
    sent.end();
  });

/** What a raw answer shows a client: status, body, type, caching, and any CORS headers. */
const shownOf = ({ status, headers, body }: RawAnswer) => ({
  status,
  body,
  type: headers["content-type"],
  cache: headers["cache-control"],
  cors: Object.keys(headers).filter((name) => name.startsWith("access-control-")),
});

/** A raw answer as it went out on the wire, but for the two headers each answer has its own of. */
const wireOf = ({ status, headers, body }: RawAnswer) => ({
  status,
  body,
  headers: Object.fromEntries(
    Object.entries(headers).filter(([name]) => name !== "date" && name !== "x-request-id"),
  ),
});

/**
 * Spellings of `/mcp` other than its own. The router reads the first six as `/mcp`: it decodes a
 * path's unreserved characters, matches any case, drops a trailing or doubled `/`, and ends a path
 * at `;`. It reads the rest as other paths.
 */
const OTHER_SPELLINGS = [
  "/%6Dcp",
  "/m%63p",
  "/MCP",
  "/mcp/",
  "//mcp",
  "/mcp;x",
  "/%2Fmcp",
  "/mcp%2F",
  "/mcp%3Fx",
  "/%256Dcp",
];

/** `/api/health` at `url`'s host, as a client behind Caddy at 203.0.113.9 asks it. */
const healthAt = (url: string) =>
  fetch(new URL("/api/health", url), { headers: { "x-forwarded-for": "203.0.113.9" } });

/** A key the core issues to `userId`, then switched to the internet, which the setting allows. */
const switchedKey = (harness: Harness, userId: string, scopes: ReadonlyArray<string>) => {
  const key = harness.core.issue(userId, scopes);

  if (!harness.core.setInternet(key, true)) throw new Error("The core refused the switch");

  return key;
};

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

    expect(listed).toEqual(
      toolsFor({ scopes: MUSIC, viaKey: true, door: "household" }).map((tool) => tool.name),
    );
    expect(listed).toContain("music_playlists_create");
    expect(
      listed.filter(
        (name) => !/^(music|core|media_radioDirectory|media_artistArtwork)_/u.test(name),
      ),
    ).toEqual([]);

    for (const tool of toolsFor({ scopes: MUSIC, viaKey: true, door: "household" })) {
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
        challenge: `Bearer resource_metadata="${HOUSEHOLD}/.well-known/oauth-protected-resource/mcp"`,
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

  it("answers 404 at the guest door while agents from the internet are off, before any check", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);

    const shut = await inSequence(4, async (index) => {
      const headers = [
        { authorization: `Bearer ${key}` },
        {},
        { authorization: wrongKey(0) },
        { authorization: `Bearer ${key}`, origin: "http://evil.test" },
      ][index];

      return (await post(harness.guestUrl, headers ?? {}, initialize("2025-11-25"))).status;
    });

    expect(shut).toEqual([404, 404, 404, 404]);

    expect((await fetch(harness.guestUrl)).status).toBe(404);
    expect(await postWithHost(harness.url, `${GUEST_HOST}:443`, key)).toBe(404);
    expect(await signIns(harness)).toBe(0);

    // Only the Host header names the door, so no other header takes a request to the guest door.
    const household = await post(
      harness.url,
      {
        authorization: `Bearer ${key}`,
        "x-forwarded-host": GUEST_HOST,
        "tailscale-funnel-request": "?1",
      },
      initialize("2025-11-25"),
    );

    expect(household.status).toBe(200);
    expect(harness.core.passDoors()).toEqual(["household"]);
  });

  it("answers every method and body at the shut guest door with one 404, ahead of CORS and the body cap", async () => {
    const harness = await start();
    const host = `${GUEST_HOST}:${new URL(harness.url).port}`;

    const send = (
      method: string,
      headers: Record<string, string>,
      chunks?: ReadonlyArray<string>,
    ) => exchange(harness.url, method, { host, ...headers }, chunks);

    const preflight = {
      origin: "http://evil.test",
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization, content-type",
    };

    const chunked = { "content-type": "application/json", "transfer-encoding": "chunked" };
    const oversized = { "content-type": "application/json", "content-length": String(200 * 1024) };

    const shut = shownOf(
      await send("POST", { "content-type": "application/json", "content-length": "2" }, ["{}"]),
    );

    expect(shut.status).toBe(404);

    const answers = [
      await send("OPTIONS", preflight),
      await send("POST", chunked, ["{", "}"]),
      await send("POST", oversized, ["{}"]),
      await send("GET", {}),
      await send("DELETE", { origin: "http://evil.test" }),
    ].map(shownOf);

    expect(answers).toEqual(answers.map(() => shut));

    // Open, the same requests reach CORS and the body cap, as anywhere else.
    harness.allowAgents(true);

    expect((await send("OPTIONS", preflight)).status).toBe(204);
    expect((await send("POST", chunked, ["{", "}"])).status).toBe(411);
    expect((await send("POST", oversized, ["{}"])).status).toBe(413);
  });

  it("serves /mcp at the guest door at its one spelling, and answers every other as a path that does not exist", async () => {
    const harness = await start();
    const host = `${GUEST_HOST}:${new URL(harness.url).port}`;
    const body = JSON.stringify(initialize("2025-11-25"));

    harness.allowAgents(true);
    const key = switchedKey(harness, "ada", MUSIC);

    const send = (path: string) =>
      exchange(
        harness.url,
        "POST",
        {
          host,
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": String(Buffer.byteLength(body)),
        },
        [body],
        path,
      );

    const missing = wireOf(await send("/no-such-path"));

    expect(missing.status).toBe(404);

    const spellings = () =>
      inSequence(OTHER_SPELLINGS.length, (index) =>
        send(OTHER_SPELLINGS[index] ?? McpRoute.MCP_PATH),
      );

    const open = await spellings();

    harness.allowAgents(false);
    const shut = await spellings();

    expect(open.map(wireOf)).toEqual(OTHER_SPELLINGS.map(() => missing));
    expect(shut.map(wireOf)).toEqual(OTHER_SPELLINGS.map(() => missing));

    // The one spelling, shut, is answered ahead of CORS and the body cap (`shutDoor`), so it lacks
    // only CORS's headers, which Caddy's own 404 drops with the rest.
    const corsless = Object.fromEntries(
      Object.entries(missing.headers).filter(
        ([name]) => !name.startsWith("access-control-") && name !== "vary",
      ),
    );

    expect(wireOf(await send(McpRoute.MCP_PATH))).toEqual({ ...missing, headers: corsless });
    expect(harness.core.passDoors()).toEqual([]);
    expect(await signIns(harness)).toBe(0);

    // Turning the setting off switched the key off; on again, its owner switches it on again.
    harness.allowAgents(true);
    expect(harness.core.setInternet(key, true)).toBe(true);
    expect((await send(McpRoute.MCP_PATH)).status).toBe(200);
    expect(harness.core.passDoors()).toEqual(["guest"]);
  });

  it("serves /mcp at the household's door at every spelling the router reads as /mcp, with the same key check", async () => {
    const harness = await start();
    const key = harness.core.issue("ada", MUSIC);
    const body = JSON.stringify(initialize("2025-11-25"));

    const send = (path: string, authorization: string) =>
      exchange(
        harness.url,
        "POST",
        {
          authorization,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": String(Buffer.byteLength(body)),
        },
        [body],
        path,
      );

    const read = OTHER_SPELLINGS.slice(0, 6);
    const unread = OTHER_SPELLINGS.slice(6);
    const keyless = wireOf(await send(McpRoute.MCP_PATH, "Basic nothing"));
    const missing = wireOf(await send("/no-such-path", "Basic nothing"));

    expect(keyless.status).toBe(401);

    const withoutKey = await inSequence(read.length, (index) =>
      send(read[index] ?? McpRoute.MCP_PATH, "Basic nothing"),
    );

    const withKey = await inSequence(read.length, (index) =>
      send(read[index] ?? McpRoute.MCP_PATH, `Bearer ${key}`),
    );

    const others = await inSequence(unread.length, (index) =>
      send(unread[index] ?? McpRoute.MCP_PATH, `Bearer ${key}`),
    );

    expect(withoutKey.map(wireOf)).toEqual(read.map(() => keyless));
    expect(withKey.map((answer) => answer.status)).toEqual(read.map(() => 200));
    expect(others.map(wireOf)).toEqual(unread.map(() => missing));
  });

  it("serves a key switched to the internet at the guest door: a read, an add, and a delete", async () => {
    const harness = await start();

    harness.allowAgents(true);
    const key = switchedKey(harness, "ada", MUSIC);
    const client = await connect(harness.guestUrl, key);

    expect(await toolNames(client)).toEqual(
      toolsFor({ scopes: MUSIC, viaKey: true, door: "guest" }).map((tool) => tool.name),
    );
    expect(await playlistNames(client)).toEqual([]);

    const created = await call(client, "music_playlists_create", { name: "Road trip" });

    expect(created.isError).toBe(false);
    expect(harness.core.playlistsOf("ada")).toEqual(["Road trip"]);

    const { playlistId } = Schema.decodeUnknownSync(Schema.Struct({ playlistId: Schema.String }))(
      created.json,
    );

    expect((await call(client, "music_playlists_remove", { playlistId })).isError).toBe(false);
    expect(harness.core.playlistsOf("ada")).toEqual([]);
    expect(harness.core.passDoors()).toEqual(["guest"]);
    expect(harness.core.lastUsedOf(key)).not.toBeNull();

    await client.close();
  });

  it("keeps a restore and the imports from an admin key at the guest door, and offers them at home", async () => {
    const harness = await start();

    const homeOnly = [
      "media_backups_restore",
      "media_imports_connect",
      "media_imports_preview",
      "media_imports_start",
    ];

    harness.allowAgents(true);
    const key = switchedKey(harness, "ada", ["admin"]);

    const [away, home] = await Promise.all([
      connect(harness.guestUrl, key),
      connect(harness.url, key),
    ]);

    const listedAway = await toolNames(away);
    const listedHome = await toolNames(home);

    expect(listedHome).toEqual(expect.arrayContaining(homeOnly));
    expect(listedAway.filter((name) => homeOnly.includes(name))).toEqual([]);
    expect(listedHome.filter((name) => !listedAway.includes(name))).toEqual(homeOnly);

    await Promise.all(
      homeOnly.map((name) =>
        expect(away.callTool({ name, arguments: {} })).rejects.toMatchObject({ code: -32602 }),
      ),
    );

    await Promise.all([away.close(), home.close()]);
  });

  it("refuses a key not switched to the internet at the guest door as a made-up key: charged, no session, no last use", async () => {
    const harness = await start();

    harness.allowAgents(true);
    const plain = harness.core.issue("ada", MUSIC);

    const refusalOf = async (authorization: string) => {
      const response = await post(harness.guestUrl, { authorization }, initialize("2025-11-25"));

      return {
        status: response.status,
        challenge: response.headers.get("www-authenticate"),
        session: response.headers.get("mcp-session-id"),
        body: await response.text(),
      };
    };

    const { burst, perSecond } = addressBudgets.signIn;
    const started = Date.now();
    const madeUp = await refusalOf(wrongKey(0));

    expect(madeUp.status).toBe(401);
    expect(await refusalOf(`Bearer ${plain}`)).toEqual(madeUp);
    expect(harness.core.sessions()).toEqual([]);
    expect(harness.core.lastUsedOf(plain)).toBeNull();

    // Both spent a try of the address's one sign-in budget, which refills while the requests run.
    const { served, limited } = await untilLimited(burst * 2, (attempt) =>
      post(
        harness.guestUrl,
        { authorization: attempt % 2 === 0 ? `Bearer ${plain}` : wrongKey(attempt + 1) },
        initialize("2025-11-25"),
      ),
    );

    expect(new Set(served)).toEqual(new Set([401]));
    expect(served.length).toBeGreaterThanOrEqual(burst - 2);
    expect(served.length).toBeLessThanOrEqual(burst - 2 + refilledSince(started, perSecond));
    expect(limited?.status).toBe(429);
    expect(harness.core.sessions()).toEqual([]);
  });

  it("serves the guest door only from an entry it redeemed itself, never the household's", async () => {
    const harness = await start();

    harness.allowAgents(true);
    const key = harness.core.issue("ada", MUSIC);
    const household = await connect(harness.url, key);

    expect(await playlistNames(household)).toEqual([]);

    const atGuest = await post(
      harness.guestUrl,
      { authorization: `Bearer ${key}` },
      initialize("2025-11-25"),
    );

    expect(atGuest.status).toBe(401);
    expect(await playlistNames(household)).toEqual([]);

    harness.core.setInternet(key, true);
    const guest = await connect(harness.guestUrl, key);

    expect(await playlistNames(guest)).toEqual([]);
    expect(harness.core.passDoors()).toEqual(["household", "guest", "guest"]);
    expect(harness.core.liveSessionsOf(key)).toHaveLength(2);

    await Promise.all([household.close(), guest.close()]);
  });

  it("ends public use on the next request once the key or the setting is off, while the household's carries on", async () => {
    const harness = await start();

    harness.allowAgents(true);
    const key = switchedKey(harness, "ada", MUSIC);
    const guest = await connect(harness.guestUrl, key);
    const household = await connect(harness.url, key);

    expect(await playlistNames(guest)).toEqual([]);
    expect(await playlistNames(household)).toEqual([]);

    harness.core.setInternet(key, false);

    await expect(guest.listTools()).rejects.toMatchObject({ code: 401 });
    expect(await playlistNames(household)).toEqual([]);
    await expect.poll(() => harness.core.liveSessionsOf(key)).toHaveLength(1);

    harness.core.setInternet(key, true);
    const again = await connect(harness.guestUrl, key);

    expect(await playlistNames(again)).toEqual([]);

    // Off on the core before the media service heard of it: the core refuses the next request.
    harness.allowAgents(false, { watched: false });

    await expect(again.listTools()).rejects.toMatchObject({ code: 401 });
    expect(await playlistNames(household)).toEqual([]);

    harness.allowAgents(false);

    const atGuest = () =>
      post(harness.guestUrl, { authorization: `Bearer ${key}` }, initialize("2025-11-25"));

    expect((await atGuest()).status).toBe(404);
    expect(harness.core.setInternet(key, true)).toBe(false);

    // Turning the setting off ended the key's switch: on again, the key stays off until switched.
    harness.allowAgents(true);
    expect((await atGuest()).status).toBe(401);
    expect(harness.core.setInternet(key, true)).toBe(true);
    expect((await atGuest()).status).toBe(200);

    await Promise.all([guest.close(), household.close(), again.close()]);
  });

  it("limits one person's requests at the guest door across their keys, and not another's", async () => {
    const harness = await start();

    harness.allowAgents(true);
    const key = switchedKey(harness, "ada", MUSIC);
    const other = switchedKey(harness, "ada", MUSIC);
    const bo = switchedKey(harness, "bo", MUSIC);
    const { burst, perSecond } = McpRoute.PERSON_BUDGET;
    const started = Date.now();

    // Alternating ada's two keys; the budget refills while the requests run, by up to `refilled`.
    const { served, limited } = await untilLimited(burst * 2, (index) =>
      opening(harness.guestUrl, index % 2 === 0 ? key : other),
    );

    const refilled = Math.ceil(((Date.now() - started) / 1000) * perSecond);

    expect(new Set(served)).toEqual(new Set([200]));
    expect(served.length).toBeGreaterThanOrEqual(burst);
    expect(served.length).toBeLessThanOrEqual(burst + refilled);
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await opening(harness.guestUrl, bo)).status).toBe(200);
    expect((await opening(harness.url, key)).status).toBe(200);
  }, 30_000);

  it("runs at most PERSON_CONCURRENCY of one person's requests at the guest door at once", async () => {
    const harness = await start({ callTimeout: Duration.seconds(10) });

    harness.allowAgents(true);
    const key = switchedKey(harness, "ada", MUSIC);
    const client = await connect(harness.guestUrl, key);

    // A read, since a session's mutations reach the core one at a time and its reads do not.
    await Effect.runPromise(harness.fake.handle("music/playlists:list", () => Effect.never));

    const hanging = Array.from({ length: McpRoute.PERSON_CONCURRENCY }, (_, index) =>
      call(client, "music_playlists_list", {
        paginationOpts: { numItems: index + 1, cursor: null },
      }),
    );

    // Each call holds its place by the time the core has it; no request asks for one before all
    // do, so none takes a place a call needs, however slowly they start.
    await expect
      .poll(
        async () =>
          (await Effect.runPromise(harness.fake.requestsTo("music/playlists:list"))).length,
        { timeout: 9_000 },
      )
      .toBe(McpRoute.PERSON_CONCURRENCY);
    expect((await opening(harness.guestUrl, key)).status).toBe(429);
    expect((await opening(harness.url, key)).status).toBe(200);

    const ended = await Promise.all(hanging);

    expect(ended.every((result) => result.isError)).toBe(true);
    expect((await opening(harness.guestUrl, key)).status).toBe(200);

    await client.close();
  }, 30_000);

  it("closes a person's own oldest entry past ENTRIES_PER_PERSON, never another person's", async () => {
    const harness = await start();
    const bo = harness.core.issue("bo", MUSIC);
    const boClient = await connect(harness.url, bo);

    expect(await playlistNames(boClient)).toEqual([]);

    const adaKeys = Array.from({ length: McpRoute.ENTRIES_PER_PERSON + 1 }, () =>
      harness.core.issue("ada", MUSIC),
    );

    const opened = await inSequence(adaKeys.length, async (index) => {
      const response = await post(
        harness.url,
        { authorization: `Bearer ${adaKeys[index] ?? ""}` },
        initialize("2025-11-25"),
      );

      return response.status;
    });

    expect(new Set(opened)).toEqual(new Set([200]));
    await expect.poll(() => harness.core.liveSessionsOf(adaKeys[0] ?? "")).toEqual([]);

    for (const key of adaKeys.slice(1)) {
      expect(harness.core.liveSessionsOf(key)).toHaveLength(1);
    }

    expect(harness.core.liveSessionsOf(bo)).toHaveLength(1);
    expect(await playlistNames(boClient)).toEqual([]);

    await boClient.close();
  });

  it("charges a person past their budget for each key redeemed at the guest door", async () => {
    const harness = await start();

    harness.allowAgents(true);

    const keys = Array.from({ length: McpRoute.ENTRIES_PER_PERSON + 1 }, () =>
      switchedKey(harness, "ada", MUSIC),
    );

    const { burst, perSecond } = addressBudgets.signIn;
    const person = McpRoute.PERSON_BUDGET;
    const started = Date.now();

    // Past ada's budget with one key, whose entry was redeemed once.
    const { served: first, limited } = await untilLimited(person.burst * 2, () =>
      opening(harness.guestUrl, keys[0] ?? ""),
    );

    expect(limited?.status).toBe(429);

    const before = await signIns(harness);
    const cycledFrom = Date.now();

    const cycled = await inSequence(45, async (index) => {
      const response = await opening(harness.guestUrl, keys[index % keys.length] ?? "");

      return response.status;
    });

    // Ada's budget refills while the requests run, and each request it lets through may redeem
    // its key with the try given back. Every other redemption keeps a try of the address's budget.
    const served = cycled.filter((status) => status === 200).length;

    expect(cycled.filter((status) => status !== 200 && status !== 429)).toEqual([]);
    expect(first.length + served).toBeLessThanOrEqual(
      person.burst + refilledSince(started, person.perSecond),
    );
    expect((await signIns(harness)) - before).toBeLessThanOrEqual(
      burst + refilledSince(cycledFrom, perSecond) + served,
    );
  }, 30_000);

  it("charges a person cycling more keys than they may hold open at the guest door, and no one at home", async () => {
    const harness = await start();

    harness.allowAgents(true);

    const keys = Array.from({ length: McpRoute.ENTRIES_PER_PERSON + 1 }, () =>
      switchedKey(harness, "ada", MUSIC),
    );

    const { burst } = addressBudgets.signIn;

    const cycle = (url: string) =>
      inSequence(45, async (index) => {
        const response = await opening(url, keys[index % keys.length] ?? "");

        return response.status;
      });

    const atHome = await cycle(harness.url);

    expect(new Set(atHome)).toEqual(new Set([200]));

    const before = await signIns(harness);
    const started = Date.now();
    const away = await cycle(harness.guestUrl);

    // The first ENTRIES_PER_PERSON redemptions have room and give their try back; every later one
    // keeps a try of the address's budget, which refills while the requests run.
    expect(away).toContain(429);
    expect((await signIns(harness)) - before).toBeLessThanOrEqual(
      McpRoute.ENTRIES_PER_PERSON + burst + refilledSince(started, addressBudgets.signIn.perSecond),
    );
  }, 30_000);

  it("keeps the guest door's budgets apart, so refused keys there spend none of the household's", async () => {
    const harness = await start();

    harness.allowAgents(true);
    const working = harness.core.issue("ada", MUSIC);
    const { burst, perSecond } = addressBudgets.signIn;
    const started = Date.now();

    const refused = await untilLimited(burst * 2, (attempt) =>
      post(harness.guestUrl, { authorization: wrongKey(attempt) }, initialize("2025-11-25")),
    );

    expect(new Set(refused.served)).toEqual(new Set([401]));
    expect(refused.served.length).toBeGreaterThanOrEqual(burst);
    expect(refused.served.length).toBeLessThanOrEqual(burst + refilledSince(started, perSecond));
    expect(refused.limited?.status).toBe(429);

    const password = await fetch(harness.signInUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "password", params: { username: "ada", password: "pw" } }),
    });

    expect(password.status).not.toBe(429);
    expect((await opening(harness.url, working)).status).toBe(200);

    // The unauthenticated routes' budgets too: the guest door's health checks, 60 at once and 10 a
    // second after, leave the household's whole.
    const healthFrom = Date.now();
    const away = await untilLimited(600, () => healthAt(harness.guestUrl));

    expect(away.served.length).toBeGreaterThanOrEqual(60);
    expect(away.served.length).toBeLessThanOrEqual(60 + refilledSince(healthFrom, 10));
    expect(away.limited?.status).toBe(429);
    expect((await healthAt(harness.url)).status).not.toBe(429);
  }, 30_000);

  it("spends one sign-in budget per address for passwords at the boundary and keys at /mcp", async () => {
    const harness = await start();
    const started = Date.now();

    const passwords = await inSequence(5, async () => {
      const response = await fetch(harness.signInUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "password", params: { username: "ada", password: "pw" } }),
      });

      return response.status;
    });

    expect(passwords).not.toContain(429);

    // The budget of 10 refills while the requests run.
    const keys = await untilLimited(20, (attempt) =>
      post(harness.url, { authorization: wrongKey(attempt) }, initialize("2025-11-25")),
    );

    expect(new Set(keys.served)).toEqual(new Set([401]));
    expect(keys.served.length).toBeGreaterThanOrEqual(5);
    expect(keys.served.length).toBeLessThanOrEqual(
      5 + refilledSince(started, addressBudgets.signIn.perSecond),
    );
    expect(keys.limited?.status).toBe(429);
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

    const adaTools = toolsFor({ scopes: MUSIC, viaKey: true, door: "household" }).map(
      (tool) => tool.name,
    );

    const boTools = toolsFor({
      scopes: [...MOVIES, "music:read", "music:edit"],
      viaKey: true,
      door: "household",
    }).map((tool) => tool.name);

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
    const opened = await inSequence(McpRoute.ENTRIES_MAX, async (other) => {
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

    const opened = await inSequence(McpRoute.ENTRIES_MAX - 1, async (other) => {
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
      McpRoute.ENTRIES_MAX,
    );

    await first.close();
  });

  it("answers the key past the capacity at once while the core never answers a sign-out", async () => {
    const harness = await start();

    const opened = await inSequence(McpRoute.ENTRIES_MAX, async (person) => {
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
      toolsFor({ scopes: MUSIC, viaKey: true, door: "household" }).map((tool) => tool.name),
    );

    harness.core.narrowAccess("ada", ["music:read"]);

    // The narrower session gets a new MCP server, which does not know the old MCP session.
    await expect(client.listTools()).rejects.toMatchObject({ code: 404 });
    expect(await signIns(harness)).toBe(2);

    const again = await connect(harness.url, key);

    const narrower = toolsFor({ scopes: ["music:read"], viaKey: true, door: "household" }).map(
      (tool) => tool.name,
    );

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
