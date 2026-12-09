import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { LANES, revokeLeftKey } from "./lanes.ts";
import type { CellDirs, CliOutput, Server } from "./model.ts";

/** The cell folders `prepare` takes; the MCP lane writes nothing into them. */
const CELL: CellDirs = {
  root: "/nowhere",
  bin: "/nowhere/bin",
  lib: "/nowhere/lib",
  etc: "/nowhere/etc",
  work: "/nowhere/work",
  home: "/nowhere/home",
  config: "/nowhere/config",
  log: "/nowhere/log",
};

/**
 * A stack at the `lar` seam: it answers the session's scopes and makes a key, records every call,
 * and answers a revoke with `revokeExit`.
 */
const stackWith = (revokeExit: number) => {
  const calls: Array<ReadonlyArray<string>> = [];

  const answers: ReadonlyArray<readonly [string, unknown]> = [
    ["auth sessions current", { scopes: ["music:read", "music:control"] }],
    ["auth api-keys create", { keyId: "key1", key: "a-placeholder" }],
  ];

  const server: Server = {
    url: "http://localhost:40959",
    cliJs: "/nowhere/lar.js",
    password: "password123",
    version: "",
    lar: (person, args, schema) => {
      calls.push([person, ...args]);

      const answer = answers.find(([command]) => args.join(" ").startsWith(command));

      return answer === undefined
        ? Promise.reject(new Error(`unexpected: ${args.join(" ")}`))
        : Promise.resolve(Schema.decodeUnknownSync(schema)(answer[1]));
    },
    attempt: (person, args): Promise<CliOutput> => {
      calls.push([person, ...args]);

      return Promise.resolve({ code: revokeExit, stdout: "", stderr: "exit says why" });
    },
    keepSignedIn: () => Promise.reject(new Error("unexpected")),
    bearer: () => Promise.reject(new Error("unexpected")),
    post: () => Promise.reject(new Error("unexpected")),
  };

  return { server, calls };
};

describe("the MCP lane", () => {
  it("reaches only the stack's /mcp, with a key named as a person would name it", async () => {
    const { server, calls } = stackWith(0);
    const access = await LANES.mcp.prepare(server, "aiko", CELL);

    expect(LANES.mcp.reach).toBe("mcp");
    expect(access.mcpServers).toEqual({
      lar: { type: "http", url: "http://localhost:40959/mcp", bearer: "a-placeholder" },
    });
    expect(access.laneKeys).toEqual(["key1"]);
    expect(calls).toContainEqual([
      "aiko",
      "auth",
      "api-keys",
      "create",
      "--name",
      "Agent",
      "--scopes",
      "music:read,music:control",
      "--expires-in-days",
      "1",
    ]);
  });

  it.each([
    ["revokes its key by id", 0],
    ["takes a key the agent revoked itself", 5],
  ])("%s", async (_what, exit) => {
    const { server, calls } = stackWith(exit);
    const access = await LANES.mcp.prepare(server, "aiko", CELL);

    await access.release();

    expect(calls.at(-1)).toEqual(["aiko", "auth", "api-keys", "revoke", "--key-id", "key1"]);
  });

  it("fails a revoke that did not go, naming whose key it is and its id", async () => {
    const { server } = stackWith(1);
    const access = await LANES.mcp.prepare(server, "aiko", CELL);

    await expect(access.release()).rejects.toThrow(
      "Could not revoke aiko's API key key1: exit says why",
    );
  });

  it("renews the harness's sign-ins before it revokes a key a run that is gone left", async () => {
    const { server, calls } = stackWith(0);
    let signedIn = false;

    const stack: Server = {
      ...server,
      attempt: (person, args) =>
        signedIn
          ? server.attempt(person, args)
          : Promise.resolve({ code: 3, stdout: "", stderr: "not signed in" }),
      keepSignedIn: () => {
        signedIn = true;

        return Promise.resolve(["aiko"]);
      },
    };

    await revokeLeftKey(stack, { stack: stack.url, person: "aiko", keyId: "key1" });

    expect(calls).toEqual([["aiko", "auth", "api-keys", "revoke", "--key-id", "key1"]]);
  });

  it("leaves the CLI lane the whole stack", () => {
    expect(LANES.cli.reach).toBe("all");
  });
});
