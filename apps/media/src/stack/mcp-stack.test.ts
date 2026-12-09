import { join } from "node:path";

import { toolsFor } from "@lar-media/tools/tools";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Effect, Exit, Schema, Scope } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { makeWorkDir, removeDir } from "../testing/core-host.ts";
import { core, issueServiceKey, personIn, startCoreServer } from "../testing/core-stack.ts";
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

    expect(listed).toEqual(toolsFor({ scopes: SCOPES, viaKey: true }).map((tool) => tool.name));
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
});
