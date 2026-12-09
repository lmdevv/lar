import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Schema } from "effect";

const binary = join(import.meta.dirname, "..", "..", "dist", "lar.js");

/**
 * An MCP client, the official SDK's, that started the built `lar mcp` with only PATH plus `env`
 * as its server, as Claude Code does.
 */
export const connectMcp = async (env: Readonly<Record<string, string>>): Promise<Client> => {
  const client = new Client({ name: "lar-mcp-test", version: "1.0.0" });

  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [binary, "mcp"],
      env: { PATH: process.env["PATH"] ?? "", ...env },
      stderr: "ignore",
    }),
  );

  return client;
};

const ToolText = Schema.Struct({
  content: Schema.Tuple([Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })]),
  isError: Schema.optionalKey(Schema.Boolean),
});

const JsonText = Schema.fromJsonString(Schema.Json);

type ToolResult = Awaited<ReturnType<Client["callTool"]>>;

/** A tool result's one text block, parsed, and whether it is an error. */
export const answerOf = (result: ToolResult) => {
  const { content, isError } = Schema.decodeUnknownSync(ToolText)(result);
  const json = Schema.decodeSync(JsonText)(content[0].text);

  return { json, isError: isError === true };
};

/** The names of the tools the client's server lists. */
export const toolNames = async (client: Client): Promise<ReadonlyArray<string>> =>
  (await client.listTools()).tools.map((tool) => tool.name);
