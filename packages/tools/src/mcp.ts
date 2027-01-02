/**
 * The agent tools as one MCP server's tools, for one caller. `lar mcp` registers them on its stdio
 * server for the process's one session; the media service's `/mcp` builds one server per API key
 * from the same `layer`.
 */
import type { Does } from "@lar-media/contracts/command";
import { Context, Effect, Layer, Schema } from "effect";
import type { Array as Arr } from "effect";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";

import type { Caller, Runner, Tool } from "./tools";
import { ToolFailure, toolsFor } from "./tools";

/**
 * The protocol revisions served: the ones Claude Code (`2025-11-25`) and Codex (`2025-06-18`)
 * negotiate. A client that offers another gets the first.
 */
export const protocols: Arr.NonEmptyReadonlyArray<McpProtocol.ProtocolAdapter> = [
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
];

/** What the server tells an agent when it connects: what the tools reach and how they behave. */
export const instructions = [
  "Lar is this person's self-hosted server for movies, shows, and music.",
  "Each tool runs one command as the person who connected and is named as the command with its dots as underscores: music_playlists_create runs music.playlists.create.",
  "IDs come from earlier results; never invent them.",
  "A list takes paginationOpts {numItems, cursor}, with cursor null for the first page, and answers page, continueCursor, and isDone.",
  'A failed call answers isError with {"error":{"code","message"}}.',
].join(" ");

/**
 * The MCP hints of each label: a read changes nothing; an add changes nothing that exists; an edit
 * or a delete can change or remove what a person keeps. The other two hints are the protocol's
 * defaults, written out so every tool lists all four.
 */
const HINTS = {
  reads: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  adds: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  edits: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  deletes: {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  },
} as const satisfies { readonly [Label in Does]: typeof McpSchema.ToolAnnotations.Encoded };

const isJsonObject = Schema.is(Schema.JsonObject);

const decodeInputSchema = Schema.decodeUnknownEffect(McpSchema.ToolJson);

/** A result as JSON text, the only content a tool answers: no structured content, no schema. */
const answered = (json: Schema.Json): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({ content: [{ type: "text", text: JSON.stringify(json) }] });

/**
 * A failure as a tool result with what `lar call` prints for it, so the agent can correct itself.
 * JSON leaves out a request id the failure does not have.
 */
const failed = ({ code, message, requestId }: ToolFailure): McpSchema.CallToolResult =>
  new McpSchema.CallToolResult({
    isError: true,
    content: [{ type: "text", text: JSON.stringify({ error: { code, message, requestId } }) }],
  });

const notAnObject = new ToolFailure({
  code: "invalid_args",
  message: "Invalid arguments: arguments: Expected a JSON object",
});

/** Registers one tool on the server, run through `runner`. */
const register = Effect.fnUntraced(function* (tool: Tool, runner: Runner) {
  const server = yield* McpServer.McpServer;
  // The generator writes every argument schema as an object, so a failure here is a bug.
  const inputSchema = yield* decodeInputSchema(tool.inputSchema).pipe(Effect.orDie);

  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: `${tool.summary}.`,
      inputSchema,
      annotations: HINTS[tool.does],
    }),
    annotations: Context.empty(),
    handle: (payload: Schema.Json) =>
      (isJsonObject(payload) ? tool.run(runner, payload) : Effect.fail(notAnObject)).pipe(
        Effect.match({ onSuccess: answered, onFailure: failed }),
      ),
  });
});

/**
 * The tools `caller` may run, registered on the MCP server and run through `runner`. A tool the
 * caller may not run is not registered, so calling it answers as calling an unknown tool does.
 */
export const layer = (
  caller: Caller,
  runner: Runner,
): Layer.Layer<never, never, McpServer.McpServer> =>
  Layer.effectDiscard(
    Effect.forEach(toolsFor(caller), (tool) => register(tool, runner), { discard: true }),
  );
