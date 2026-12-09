import { spawn } from "node:child_process";
import { once } from "node:events";

import { describe, expect, it } from "vitest";

import { claudeMcpConfig, codexMcpSettings, signalGroup } from "./harnesses.ts";
import type { McpServer } from "./model.ts";

const TOKEN = "placeholder-token";

const lar: McpServer = { type: "http", url: "http://localhost:40959/mcp", bearer: TOKEN };

const servers = { lar };

describe("claudeMcpConfig", () => {
  it("gives an HTTP server its bearer token as a header, in the file the harness writes", () => {
    expect(JSON.parse(claudeMcpConfig(servers))).toEqual({
      mcpServers: {
        lar: {
          type: "http",
          url: "http://localhost:40959/mcp",
          headers: { Authorization: `Bearer ${TOKEN}` },
        },
      },
    });
  });

  it("keeps a stdio server as it is", () => {
    expect(
      JSON.parse(
        claudeMcpConfig({ lar: { type: "stdio", command: "lar", args: ["mcp"], env: {} } }),
      ),
    ).toEqual({ mcpServers: { lar: { type: "stdio", command: "lar", args: ["mcp"], env: {} } } });
  });

  it("refuses a server name that is not a plain word", () => {
    expect(() => claudeMcpConfig({ "lar.x": lar })).toThrow("An MCP server cannot be named lar.x");
  });
});

describe("codexMcpSettings", () => {
  it("names the variable that holds an HTTP server's token, never the token, and runs its tools", () => {
    const { settings, env } = codexMcpSettings(servers);

    expect(settings).toEqual([
      'mcp_servers.lar.url="http://localhost:40959/mcp"',
      'mcp_servers.lar.bearer_token_env_var="LAR_MCP_TOKEN"',
      'mcp_servers.lar.default_tools_approval_mode="approve"',
    ]);
    expect(env).toEqual({ LAR_MCP_TOKEN: TOKEN });
    expect(settings.join(" ")).not.toContain(TOKEN);
  });

  it("starts a stdio server with its command, arguments, and variables", () => {
    expect(
      codexMcpSettings({ lar: { type: "stdio", command: "lar", args: ["mcp"], env: { A: "1" } } }),
    ).toEqual({
      settings: [
        'mcp_servers.lar.command="lar"',
        'mcp_servers.lar.args=["mcp"]',
        'mcp_servers.lar.env.A="1"',
        'mcp_servers.lar.default_tools_approval_mode="approve"',
      ],
      env: {},
    });
  });
});

describe("signalGroup", () => {
  it("stops every process of a group", async () => {
    const child = spawn("/bin/sh", ["-c", "sleep 60 & wait"], { detached: true, stdio: "ignore" });
    const closed = once(child, "close");

    signalGroup(child.pid ?? Number.NaN, "SIGKILL");

    expect(await closed).toEqual([null, "SIGKILL"]);
  });

  it("leaves a group that has already ended alone", async () => {
    const child = spawn("/bin/sh", ["-c", "exit 0"], { detached: true, stdio: "ignore" });

    await once(child, "close");

    expect(() => {
      signalGroup(child.pid ?? Number.NaN, "SIGKILL");
    }).not.toThrow();
  });
});
