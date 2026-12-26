import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";

import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { jwtExpiringAt, Reply } from "@lar-media/sdk/testing/fake-convex";
import { Effect, Schema } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ExitCode } from "./cli-errors";
import { writePrivateFile } from "./files";
import { answerOf, connectMcp, toolNames } from "./testing/mcp-client";
import { withMediaService } from "./testing/media-service";
import { buildCli, makeTempDir, removeDir, runCli, startCli } from "./testing/process";

let root = "";

let homes = 0;

beforeAll(async () => {
  buildCli();
  root = await makeTempDir("lar-mcp-test-");
}, 60_000);

afterAll(() => removeDir(root));

/** A config home of its own, with nothing stored. */
const freshHome = () => {
  homes += 1;
  const dir = join(root, String(homes));

  return { XDG_CONFIG_HOME: dir, HOME: dir };
};

const MUSIC_SCOPES = ["music:read", "music:play", "music:edit"];

/** `core.auth.sessions.current`'s answer for a session of `kind` holding `scopes`. */
const currentSession = (kind: "password" | "apiKey", scopes: ReadonlyArray<string>) =>
  Reply.Success({
    value: {
      userId: "user-1",
      username: "ada",
      displayName: null,
      role: kind === "password" ? "owner" : "member",
      sessionId: "session-1",
      kind,
      scopes: [...scopes],
      device: null,
      internet: false,
    },
  });

const PLAYLIST = {
  id: "playlist-1",
  name: "Road trip",
  description: null,
  trackCount: 0,
  durationMs: 0,
  artUrls: [],
  updatedAt: 1_765_000_000_000,
  owner: { id: "user-1", name: "ada" },
  visibility: "private",
  sharedWithPeople: false,
  access: "owner",
};

/** A media service that answers `diagnostics.sessions` with no sessions. */
const mediaService = (request: IncomingMessage, response: ServerResponse): void => {
  if (request.url === "/api/diagnostics/sessions") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end("[]");
  } else {
    response.writeHead(404).end();
  }
};

/** Runs `body` with a fake core and a media service, then closes both. */
const withServers = <A>(
  body: (fake: FakeConvex.FakeConvex, mediaUrl: string) => Promise<A>,
): Promise<A> =>
  withMediaService(mediaService, (mediaUrl) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(FakeConvex.make, (fake) => Effect.promise(() => body(fake, mediaUrl))),
      ),
    ),
  );

/** A home whose default profile holds a password session for the fake core. */
const signedInHome = async (fake: FakeConvex.FakeConvex, mediaUrl: string) => {
  const env = freshHome();

  await writePrivateFile(
    join(env.XDG_CONFIG_HOME, "lar", "sessions", "default.json"),
    JSON.stringify({
      url: fake.url,
      mediaUrl,
      session: {
        token: jwtExpiringAt(Date.now() + 3_600_000, "user-1|session-1"),
        refreshToken: "refresh-1",
      },
    }),
  );

  return env;
};

describe("lar mcp", () => {
  it("lists only the tools the session's scopes allow, and none that refuse a key to a key", async () => {
    const { owner, key, signIns } = await withServers(async (fake, mediaUrl) => {
      const ownerEnv = await signedInHome(fake, mediaUrl);

      await Effect.runPromise(
        fake.reply(
          "core/auth/sessions:current",
          currentSession("password", ["account", "admin", ...MUSIC_SCOPES, "movies:read"]),
        ),
      );

      const ownerClient = await connectMcp(ownerEnv);
      const ownerTools = await toolNames(ownerClient);

      await ownerClient.close();

      await Effect.runPromise(
        Effect.all([
          fake.reply("core/auth/sessions:current", currentSession("apiKey", MUSIC_SCOPES)),
          fake.reply(
            "auth:signIn",
            Reply.Success({
              value: {
                tokens: {
                  token: jwtExpiringAt(Date.now() + 3_600_000, "user-1|session-2"),
                  refreshToken: "refresh-2",
                },
              },
            }),
          ),
        ]),
      );

      const keyClient = await connectMcp({
        ...freshHome(),
        LAR_CORE_URL: fake.url,
        LAR_CORE_SIGN_IN_URL: fake.signInUrl,
        LAR_SERVER_URL: mediaUrl,
        LAR_CORE_API_KEY: "mk_1.secret",
      });

      const keyTools = await toolNames(keyClient);

      // Several calls, then count the sign-ins: the process signed in once.
      await Promise.all(
        [1, 2, 3].map(() =>
          keyClient.callTool({ name: "core_auth_sessions_current", arguments: {} }),
        ),
      );

      await keyClient.close();

      return {
        owner: ownerTools,
        key: keyTools,
        signIns: (await Effect.runPromise(fake.requestsTo("auth:signIn"))).length,
      };
    });

    expect(owner).toEqual(
      expect.arrayContaining([
        "music_playlists_list",
        "music_playlists_share",
        "movies_titles_list",
        "core_accounts_users_list",
        "media_backups_restore",
        "media_diagnostics_sessions",
      ]),
    );
    expect(owner).not.toContain("movies_titles_update");
    expect(key).toEqual(
      expect.arrayContaining([
        "music_playlists_list",
        "music_playlists_create",
        "music_playlists_remove",
        "core_auth_sessions_current",
      ]),
    );

    for (const hidden of [
      "music_playlists_share",
      "movies_titles_list",
      "core_accounts_users_list",
      "media_backups_restore",
      "media_diagnostics_sessions",
    ]) {
      expect(key).not.toContain(hidden);
    }

    expect(key.filter((name) => /^(movies|media)_/u.test(name)).toSorted()).toEqual(
      [
        "media_radioDirectory_artwork",
        "media_radioDirectory_facets",
        "media_radioDirectory_resolve",
        "media_radioDirectory_search",
        ...(key.includes("music_radio_create")
          ? ["media_radioDirectory_preview", "media_radioDirectory_save"]
          : []),
      ].toSorted(),
    );
    expect(signIns).toBe(1);
  });

  it("reads, adds, and deletes through the core and the media service, encoding as lar call does", async () => {
    const answers = await withServers(async (fake, mediaUrl) => {
      const env = await signedInHome(fake, mediaUrl);

      await Effect.runPromise(
        Effect.all([
          fake.reply(
            "core/auth/sessions:current",
            currentSession("password", [...MUSIC_SCOPES, "movies:read"]),
          ),
          fake.reply(
            "music/playlists:list",
            Reply.Success({ value: { page: [PLAYLIST], isDone: true, continueCursor: "end" } }),
          ),
          fake.reply(
            "music/playlists:create",
            Reply.Success({ value: { playlistId: "playlist-2", rest: [] } }),
          ),
          fake.reply("music/playlists:remove", Reply.Success({ value: null })),
        ]),
      );

      const client = await connectMcp(env);

      const read = await client.callTool({
        name: "music_playlists_list",
        arguments: { paginationOpts: { numItems: 10, cursor: null } },
      });

      const added = await client.callTool({
        name: "music_playlists_create",
        arguments: { name: "Night drive" },
      });

      const deleted = await client.callTool({
        name: "music_playlists_remove",
        arguments: { playlistId: "playlist-2" },
      });

      const media = await client.callTool({ name: "media_diagnostics_sessions", arguments: {} });

      await client.close();

      const sent = await Effect.runPromise(fake.requests);

      return { read, added, deleted, media, sent };
    });

    expect(answerOf(answers.read)).toEqual({
      json: { page: [PLAYLIST], isDone: true, continueCursor: "end" },
      isError: false,
    });
    expect(answerOf(answers.added)).toEqual({
      json: { playlistId: "playlist-2", rest: [] },
      isError: false,
    });
    expect(answerOf(answers.deleted)).toEqual({ json: null, isError: false });
    expect(answerOf(answers.media)).toEqual({ json: [], isError: false });
    expect(answers.added).not.toHaveProperty("structuredContent");
    expect(
      answers.sent.flatMap((request) =>
        request.path.startsWith("music/") ? [[request.path, request.args]] : [],
      ),
    ).toEqual([
      ["music/playlists:list", { paginationOpts: { numItems: 10, cursor: null } }],
      ["music/playlists:create", { name: "Night drive" }],
      ["music/playlists:remove", { playlistId: "playlist-2" }],
    ]);
  });

  it("answers a refusal and bad arguments as error results, and a hidden tool as an unknown one", async () => {
    const answers = await withServers(async (fake, mediaUrl) => {
      const env = await signedInHome(fake, mediaUrl);

      await Effect.runPromise(
        Effect.all([
          fake.reply("core/auth/sessions:current", currentSession("password", MUSIC_SCOPES)),
          fake.reply(
            "music/playlists:remove",
            Reply.Failure({ code: "forbidden", message: "Only the owner can delete a playlist" }),
          ),
        ]),
      );

      const client = await connectMcp(env);

      const refused = await client.callTool({
        name: "music_playlists_remove",
        arguments: { playlistId: "playlist-9" },
      });

      const badArgs = await client.callTool({
        name: "music_playlists_create",
        arguments: { name: 7 },
      });

      await expect(
        client.callTool({ name: "core_accounts_users_list", arguments: {} }),
      ).rejects.toThrow("Tool 'core_accounts_users_list' not found");
      await expect(client.callTool({ name: "no_such_tool", arguments: {} })).rejects.toThrow(
        "Tool 'no_such_tool' not found",
      );

      await client.close();

      return {
        refused,
        badArgs,
        creates: (await Effect.runPromise(fake.requestsTo("music/playlists:create"))).length,
      };
    });

    expect(answerOf(answers.refused)).toEqual({
      json: { error: { code: "forbidden", message: "Only the owner can delete a playlist" } },
      isError: true,
    });
    expect(answerOf(answers.badArgs)).toEqual({
      json: {
        error: {
          code: "invalid_args",
          message: "Invalid arguments: name: Expected string",
        },
      },
      isError: true,
    });
    expect(answers.creates).toBe(0);
  });

  it("hints each tool from its label, with the input schema lar commands prints", async () => {
    const tools = await withServers(async (fake, mediaUrl) => {
      const env = await signedInHome(fake, mediaUrl);

      await Effect.runPromise(
        fake.reply("core/auth/sessions:current", currentSession("password", MUSIC_SCOPES)),
      );

      const client = await connectMcp(env);
      const listed = (await client.listTools()).tools;

      await client.close();

      return new Map(listed.map((tool) => [tool.name, tool]));
    });

    const hints = (name: string) => tools.get(name)?.annotations;

    expect(hints("music_playlists_list")).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(hints("music_playlists_create")).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(hints("music_playlists_moveItem")).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(hints("music_playlists_remove")).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(tools.get("music_playlists_create")).toMatchObject({
      description: "Create a playlist, with songs to start it.",
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        required: ["name"],
      },
    });
    expect(tools.get("music_playlists_create")).not.toHaveProperty("outputSchema");
    expect(tools.get("core_auth_sessions_current")?.inputSchema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {},
    });
  });
});

/**
 * What `lar mcp` wrote for `requests`, written one per line: its stdout lines once it answered each
 * request with an id, then, after stdin closes, its exit code and stderr.
 */
const rawSession = async (
  env: Readonly<Record<string, string>>,
  requests: ReadonlyArray<Schema.JsonObject>,
) => {
  const running = startCli(["mcp"], env, null);
  const lines: Array<string> = [];
  const awaited = requests.filter((request) => request["id"] !== undefined).length;
  let answers = 0;

  const answered = new Promise<void>((resolve) => {
    createInterface({ input: running.child.stdout }).on("line", (line) => {
      lines.push(line);
      answers += line.includes('"id":') ? 1 : 0;

      if (answers === awaited) resolve();
    });
  });

  for (const request of requests) running.child.stdin.write(`${JSON.stringify(request)}\n`);

  await answered;
  running.child.stdin.end();

  const { code, stderr } = await running.done;

  return { lines, code, stderr };
};

const initialize = (protocolVersion: string): Schema.JsonObject => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion, capabilities: {}, clientInfo: { name: "raw", version: "1" } },
});

const InitializeAnswer = Schema.fromJsonString(
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Finite,
    result: Schema.Struct({
      protocolVersion: Schema.String,
      serverInfo: Schema.Struct({ name: Schema.String }),
    }),
  }),
);

const ToolsAnswer = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  }),
);

const Frame = Schema.fromJsonString(
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.optionalKey(Schema.Finite),
    method: Schema.optionalKey(Schema.String),
  }),
);

const Catalog = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      name: Schema.String,
      kind: Schema.String,
      does: Schema.String,
      scope: Schema.String,
      tool: Schema.Literals(["anywhere", "household", "never"]),
    }),
  ),
);

/** The scopes of `commands`, each once. The others ask for a signed-in caller, or no one. */
const everyScope = (commands: ReadonlyArray<{ readonly scope: string }>): ReadonlyArray<string> => [
  ...new Set(
    commands.flatMap(({ scope }) => (scope === "public" || scope === "signed-in" ? [] : [scope])),
  ),
];

/** The hints a tool carries for its command's label. */
const hinted = (does: string) => ({
  readOnlyHint: does === "reads",
  destructiveHint: does === "edits" || does === "deletes",
  idempotentHint: false,
  openWorldHint: true,
});

describe("lar mcp beside lar commands", () => {
  it("lists one tool per command but those never a tool, and hints each by its label, for a session holding every scope", async () => {
    const { tools, commands, never } = await withServers(async (fake, mediaUrl) => {
      const env = await signedInHome(fake, mediaUrl);
      const listed = Schema.decodeSync(Catalog)((await runCli(["commands"], env)).stdout);
      const commandsListed = listed.filter((entry) => entry.kind !== "shortcut");
      const callable = commandsListed.filter((entry) => entry.tool !== "never");

      await Effect.runPromise(
        fake.reply("core/auth/sessions:current", currentSession("password", everyScope(callable))),
      );

      const client = await connectMcp(env);
      const served = (await client.listTools()).tools;

      await client.close();

      return {
        tools: served,
        commands: callable,
        never: commandsListed.filter((entry) => entry.tool === "never"),
      };
    });

    expect(commands.length).toBeGreaterThan(200);
    expect(never.map((command) => command.name).toSorted()).toEqual([
      "core.accounts.users.remove",
      "core.auth.apiKeys.setInternet",
      "core.auth.oauth.approve",
      "core.auth.oauth.deny",
      "core.auth.oauth.lookup",
      "core.server.agents.configure",
    ]);
    expect(Object.fromEntries(tools.map((tool) => [tool.name, tool.annotations]))).toEqual(
      Object.fromEntries(
        commands.map((command) => [command.name.replaceAll(".", "_"), hinted(command.does)]),
      ),
    );
  });
});

/** A `tools/call` of the importer's connect with `credentials`, which may be malformed. */
const connectCall = (id: number, credentials: Schema.Json): Schema.JsonObject => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: {
    name: "media_imports_connect",
    arguments: { source: "jellyfin", url: "http://nas.local:8096", credentials },
  },
});

describe("lar mcp over raw stdio", () => {
  it("serves 2025-11-25 and 2025-06-18, writes only protocol frames, and ends when stdin closes", async () => {
    const sessions = await withServers(async (fake, mediaUrl) => {
      const env = await signedInHome(fake, mediaUrl);

      await Effect.runPromise(
        Effect.all([
          fake.reply("core/auth/sessions:current", currentSession("password", MUSIC_SCOPES)),
          fake.reply(
            "core/server:info",
            Reply.Success({ value: { name: "Home", version: "99.0.0", hasOwner: true } }),
          ),
        ]),
      );

      return Promise.all(
        ["2025-11-25", "2025-06-18"].map((version) =>
          rawSession(env, [
            initialize(version),
            { jsonrpc: "2.0", method: "notifications/initialized" },
            { jsonrpc: "2.0", id: 2, method: "tools/list" },
          ]),
        ),
      );
    });

    expect(
      sessions.map(({ lines }) => Schema.decodeSync(InitializeAnswer)(lines[0] ?? "").result),
    ).toEqual([
      { protocolVersion: "2025-11-25", serverInfo: { name: "lar" } },
      { protocolVersion: "2025-06-18", serverInfo: { name: "lar" } },
    ]);

    for (const { lines, code, stderr } of sessions) {
      const frames = lines.map((line) => Schema.decodeSync(Frame)(line));

      // Every line is a frame: the two answers, then only notifications, if any.
      expect(frames.slice(0, 2).map((frame) => frame.id)).toEqual([1, 2]);
      expect(
        frames.slice(2).every((frame) => frame.method?.startsWith("notifications/") === true),
      ).toBe(true);
      expect(code).toBe(ExitCode.ok);
      expect(stderr).toContain('"code":"update_cli"');
    }
  });

  it("lists every tool to a client that asks before the server has started", async () => {
    const { listed, expected } = await withServers(async (fake, mediaUrl) => {
      const env = await signedInHome(fake, mediaUrl);
      const commands = Schema.decodeSync(Catalog)((await runCli(["commands"], env)).stdout);
      const callable = commands.filter(({ kind, tool }) => kind !== "shortcut" && tool !== "never");

      await Effect.runPromise(
        fake.reply("core/auth/sessions:current", currentSession("password", everyScope(callable))),
      );

      const { lines } = await rawSession(env, [
        initialize("2025-11-25"),
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ]);

      return {
        listed: Schema.decodeSync(ToolsAnswer)(lines[1] ?? "").result.tools,
        expected: callable.map(({ name }) => name.replaceAll(".", "_")),
      };
    });

    expect(listed.map((tool) => tool.name).toSorted()).toEqual(expected.toSorted());
  });

  it("keeps a secret argument out of every frame and off stderr when its call fails", async () => {
    const secret = "tok-must-not-appear";

    const { lines, stderr } = await withServers(async (fake, mediaUrl) => {
      const env = await signedInHome(fake, mediaUrl);

      await Effect.runPromise(
        fake.reply("core/auth/sessions:current", currentSession("password", ["admin"])),
      );

      return rawSession(env, [
        initialize("2025-11-25"),
        { jsonrpc: "2.0", method: "notifications/initialized" },
        connectCall(2, { kind: "token", token: secret }),
        connectCall(3, { kind: secret }),
        connectCall(4, secret),
      ]);
    });

    const answers = lines.filter((line) => /"id":[234]/u.test(line));

    expect(answers).toHaveLength(3);
    expect(answers.every((line) => line.includes('"isError":true'))).toBe(true);
    expect(`${lines.join("\n")}\n${stderr}`).not.toContain(secret);
  });

  it("refuses to start without a session, saying why on stderr", async () => {
    const run = await runCli(["mcp"], freshHome(), "");

    expect(run.code).toBe(ExitCode.unauthenticated);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("Not signed in");
  });
});
