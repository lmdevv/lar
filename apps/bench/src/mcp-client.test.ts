import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { delimiter, join } from "node:path";
import { text } from "node:stream/consumers";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { jailShell, toolPath } from "./jail.ts";
import { listenOnFreePort } from "./listen.ts";
import { CALL_MARK, readScriptCalls } from "./wire.ts";

const TOKEN = "placeholder-token";

/** One JSON-RPC request, as far as the tests' server reads one from the client's compact JSON. */
interface Rpc {
  readonly id: number | undefined;
  readonly method: string | undefined;
  readonly name: string | undefined;
  readonly cursor: string | undefined;
}

const readRpc = (body: string): Rpc => {
  const id = /"id":(\d+)/u.exec(body)?.[1];

  return {
    id: id === undefined ? undefined : Number(id),
    method: /"method":"([^"]+)"/u.exec(body)?.[1],
    name: /"name":"([^"]+)"/u.exec(body)?.[1],
    cursor: /"cursor":"([^"]+)"/u.exec(body)?.[1],
  };
};

/** One request the server took, as far as the tests check it. */
interface Seen {
  readonly method: string;
  readonly authorization: string | undefined;
  readonly session: string | undefined;
  readonly protocol: string | undefined;
  readonly rpc: string | null;
}

/** A JSON-RPC result the tests' server sends: a session's start, a page of tools, or a call's. */
type Result =
  | {
      readonly protocolVersion: string;
      readonly capabilities: Readonly<Record<string, never>>;
      readonly serverInfo: { readonly name: string };
    }
  | { readonly tools: ReadonlyArray<{ readonly name: string }>; readonly nextCursor?: string }
  | {
      readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
      readonly isError?: boolean;
    };

/** A JSON-RPC answer, a result or an error. */
type Answer =
  | { readonly jsonrpc: "2.0"; readonly id: number; readonly result: Result }
  | {
      readonly jsonrpc: "2.0";
      readonly id: number;
      readonly error: { readonly code: number; readonly message: string };
    };

const seen: Array<Seen> = [];

/** What the server does before it answers a tool call, while the client waits for it. */
let whileCalling: (() => Promise<void>) | undefined;

/** The command lines of this machine's processes that hold `needle`. */
const commandLinesWith = async (needle: string): Promise<ReadonlyArray<string>> => {
  const pids = (await readdir("/proc")).filter((name) => /^\d+$/u.test(name));

  const lines = await Promise.all(
    pids.map((pid) => readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => "")),
  );

  return lines.filter((line) => line.includes(needle));
};

const send = (response: ServerResponse, body: Answer, sse: boolean): void => {
  if (sse) {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`event: message\ndata: ${JSON.stringify(body)}\n\n`);
  } else {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
  }
};

const reply = (id: number, result: Result): Answer => ({ jsonrpc: "2.0", id, result });

/** A tool call's result, whose text is `json`. */
const called = (json: string, isError = false): Result => ({
  content: [{ type: "text", text: json }],
  isError,
});

/** The answer to one JSON-RPC request, as `/mcp` answers it for the tests' tools. */
const answer = (id: number, rpc: Rpc): Answer => {
  if (rpc.method === "initialize")
    return reply(id, {
      protocolVersion: "2025-06-18",
      capabilities: {},
      serverInfo: { name: "t" },
    });

  if (rpc.method === "tools/list")
    return rpc.cursor === "2"
      ? reply(id, { tools: [{ name: "music_queue_play" }] })
      : reply(id, { tools: [{ name: "music_library_search" }], nextCursor: "2" });

  if (rpc.name === "music_library_search") return reply(id, called('{"tracks":[]}'));

  if (rpc.name === "music_queue_play")
    return reply(id, called('{"error":{"code":"invalid_args","message":"No"}}', true));

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32602, message: `Tool '${rpc.name ?? ""}' not found` },
  };
};

const server = createServer((request, response) => {
  void (async () => {
    const body = await text(request);
    const rpc = body === "" ? null : readRpc(body);

    const header = (name: string) => {
      const value = request.headers[name];

      return Array.isArray(value) ? value.join(",") : value;
    };

    seen.push({
      method: request.method ?? "",
      authorization: header("authorization"),
      session: header("mcp-session-id"),
      protocol: header("mcp-protocol-version"),
      rpc: rpc?.method ?? null,
    });

    if (header("authorization") !== `Bearer ${TOKEN}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ code: "unauthenticated" }));

      return;
    }

    if (rpc?.id === undefined) {
      response.writeHead(request.method === "DELETE" ? 204 : 202);
      response.end();

      return;
    }

    if (rpc.method === "initialize") response.setHeader("mcp-session-id", "session-1");

    if (rpc.method === "tools/call") await whileCalling?.();

    send(response, answer(rpc.id, rpc), rpc.name === "music_library_search");
  })();
});

let url = "";

beforeAll(async () => {
  url = `http://127.0.0.1:${String(await listenOnFreePort(server, "127.0.0.1"))}/mcp`;
});

afterAll(() => {
  server.close();
});

/**
 * Runs the client as a scripted agent does: with only its own variables and the tools the jail
 * shows on `PATH`.
 */
const mcp = (args: ReadonlyArray<string>, token = TOKEN) =>
  new Promise<{ stdout: string; stderr: string; exit: number }>((resolve) => {
    execFile(
      jailShell(),
      [join(import.meta.dirname, "mcp-client.sh"), ...args],
      { env: { LAR_MCP_URL: url, LAR_MCP_TOKEN: token, PATH: toolPath().join(delimiter) } },
      (error, stdout, stderr) => {
        resolve({ stdout, stderr, exit: error === null ? 0 : Number(error.code) });
      },
    );
  });

const record = (tool: string, failed: boolean): string =>
  `${CALL_MARK}${JSON.stringify({ tool, failed })}\n`;

describe("the scripted MCP client", () => {
  it("prints a tool's answer, records the call, and ends its session", async () => {
    seen.length = 0;

    expect(await mcp(["music_library_search", '{"query":"Gazing"}'])).toEqual({
      stdout: '{"tracks":[]}\n',
      stderr: record("music_library_search", false),
      exit: 0,
    });

    expect(seen.map((each) => [each.method, each.rpc, each.session, each.protocol])).toEqual([
      ["POST", "initialize", undefined, undefined],
      ["POST", "notifications/initialized", "session-1", "2025-06-18"],
      ["POST", "tools/call", "session-1", "2025-06-18"],
      ["DELETE", null, "session-1", "2025-06-18"],
    ]);
    expect(new Set(seen.map((each) => each.authorization))).toEqual(new Set([`Bearer ${TOKEN}`]));
  });

  it("prints a failed command's answer to stderr, exits 1, and records the call as failed", async () => {
    expect(await mcp(["music_queue_play", "{}"])).toEqual({
      stdout: "",
      stderr: `${record("music_queue_play", true)}{"error":{"code":"invalid_args","message":"No"}}\n`,
      exit: 1,
    });
  });

  it("exits 1 for a tool the server does not offer, and records the call as failed", async () => {
    expect(await mcp(["core_permissions_grants_set", "{}"])).toEqual({
      stdout: "",
      stderr: `${record("core_permissions_grants_set", true)}{"error":{"code":-32602,"message":"Tool 'core_permissions_grants_set' not found"}}\n`,
      exit: 1,
    });
  });

  it("lists every tool the key lists, page by page, without recording a call", async () => {
    expect(await mcp(["--tools"])).toEqual({
      stdout: "music_library_search\nmusic_queue_play\n",
      stderr: "",
      exit: 0,
    });
  });

  it("exits 2 when /mcp refuses the key, recording no call", async () => {
    expect(await mcp(["music_library_search", "{}"], "another-placeholder")).toEqual({
      stdout: "",
      stderr: 'mcp: /mcp answered 401: {"code":"unauthenticated"}\n',
      exit: 2,
    });
  });

  it("keeps the token off every process's command line", async () => {
    let seenWithToken: ReadonlyArray<string> = ["not read"];

    whileCalling = async () => {
      seenWithToken = await commandLinesWith(TOKEN);
    };

    expect((await mcp(["music_library_search", "{}"])).exit).toBe(0);
    whileCalling = undefined;
    expect(seenWithToken).toEqual([]);
  });
});

describe("readScriptCalls", () => {
  it("reads the calls the scripted MCP client recorded, and nothing else on stderr", () => {
    const stderr = [
      `${CALL_MARK}${JSON.stringify({ tool: "music_library_search", failed: false })}`,
      "jq: error (at <stdin>:0): Cannot iterate over null",
      `${CALL_MARK}${JSON.stringify({ tool: "core_permissions_grants_set", failed: true })}`,
      `{"error":{"code":-32602,"message":"Tool 'core_permissions_grants_set' not found"}}`,
      `${CALL_MARK}not json`,
    ].join("\n");

    expect(readScriptCalls(stderr)).toEqual([
      { tool: "music_library_search", failed: false },
      { tool: "core_permissions_grants_set", failed: true },
    ]);
  });
});
