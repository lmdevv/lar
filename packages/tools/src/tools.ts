/**
 * The agent tools: one per command of the one command list, named with its dots as underscores,
 * listed for one caller at a time by the core's own rule. Both MCP servers, `lar mcp` over stdio
 * and `/mcp` on the media service, build their tools from this table (`mcp.ts`).
 */
import type { Does } from "@lar-media/contracts/command";
import { holdsScope, reachesTool } from "@lar-media/contracts/command-access";
import type { ToolDoor, ToolReach } from "@lar-media/contracts/command-access";
import { Effect, Predicate, Schema, SchemaIssue } from "effect";

import type { Call, Command, Session } from "./command";
import { argsJsonSchema } from "./command";
import { commands } from "./commands";
import { reportOf } from "./error-report";

/**
 * Who a tool list is for: the credential scopes the caller's session holds now, whether an API
 * key signed it in, and the door it came in at. The core checks the first two again on every
 * call; the door decides which tools exist for it at all.
 */
export interface Caller {
  readonly scopes: ReadonlyArray<string>;
  readonly viaKey: boolean;
  /** `guest` for a key used at the guest address (`/mcp` from the internet); else `household`. */
  readonly door: ToolDoor;
}

/**
 * A tool call that answered no result: its arguments did not match the command's schema
 * (`invalid_args`), or its command failed with the code and message `lar call` prints for the
 * same failure.
 */
export class ToolFailure extends Schema.TaggedError<
  ToolFailure,
  { readonly brand: unique symbol }
>()("ToolFailure", {
  code: Schema.String,
  message: Schema.String,
  /** The media service's request id, when it answered the failed request. */
  requestId: Schema.optionalKey(Schema.String),
}) {}

/** How one caller's tools run their commands: as that caller's session. */
export interface Runner {
  /** Runs a command's call as the caller, failing with what `lar call` reports for it. */
  readonly run: (call: Call) => Effect.Effect<Schema.Json, ToolFailure>;
}

/**
 * Runs every call as `session`, reporting a failure as `lar call` reports the same failure: the
 * runner of a server that holds one session per caller, such as the media service's per API key.
 */
export const sessionRunner = (session: Session): Runner => ({
  run: (call) => call(session).pipe(Effect.mapError((error) => new ToolFailure(reportOf(error)))),
});

/** One agent tool: a command of the one list, under its tool name, with what it takes. */
export interface Tool {
  /** The command's name with its dots as underscores, such as `music_playlists_create`. */
  readonly name: string;
  /** The command it runs, such as `music.playlists.create`. */
  readonly command: string;
  readonly does: Does;
  readonly scope: string;
  readonly refusesKeys: boolean;
  /** Where an agent may run it: `anywhere`, `household`, or `never`, which no list offers. */
  readonly tool: ToolReach;
  readonly summary: string;
  /** JSON Schema (draft 2020-12) of the arguments, the one `lar commands` prints for the command. */
  readonly inputSchema: Schema.Json;
  /**
   * Decodes `args` with the command's own schema and runs the command through `runner`,
   * answering its result encoded as JSON.
   */
  readonly run: (
    runner: Runner,
    args: Schema.JsonObject,
  ) => Effect.Effect<Schema.Json, ToolFailure>;
}

/** A command's tool name: its name with its dots as underscores, as the generator checks it. */
const toolName = (command: string): string => command.replaceAll(".", "_");

/** Standard Schema v1 formatter for decoding failures. */
export const issueFormatter = SchemaIssue.makeFormatterStandardSchemaV1();

/** Text form of one path segment from a formatted schema issue. */
export const issueKeyText = (segment: PropertyKey | { readonly key: PropertyKey }): string => {
  const key = Predicate.isObject(segment) ? segment.key : segment;

  return Predicate.isSymbol(key) ? (key.description ?? "symbol") : key.toString();
};

/** A schema failure as `field.path: message`, one issue after another. */
const describeIssue = (issue: SchemaIssue.Issue): string =>
  issueFormatter(issue)
    .issues.map(({ path, message }) => {
      const segments = (path ?? []).map(issueKeyText);

      return `${segments.length === 0 ? "arguments" : segments.join(".")}: ${message}`;
    })
    .join("; ");

const toolOf = (command: Command): Tool => ({
  name: toolName(command.name),
  command: command.name,
  does: command.does,
  scope: command.scope,
  refusesKeys: command.refusesKeys,
  tool: command.tool,
  summary: command.summary,
  inputSchema: argsJsonSchema(command.args),
  run: (runner, args) =>
    command.prepare(args).pipe(
      Effect.mapError(
        (error) =>
          new ToolFailure({
            code: "invalid_args",
            message: `Invalid arguments: ${describeIssue(error.issue)}`,
          }),
      ),
      Effect.flatMap(runner.run),
    ),
});

/** The tool table: one tool for every command of the one list, in its order. */
export const toolTable = (): ReadonlyArray<Tool> => commands.map(toolOf);

/**
 * Whether `caller` may run `command`: it is a tool at the caller's door (`reachesTool`), and by
 * the core's rule (`holdsScope`) the caller holds its scope, and an API key did not sign it in
 * when the command refuses keys.
 */
const mayRun = (caller: Caller, command: Command): boolean =>
  reachesTool(command.tool, caller.door) &&
  holdsScope(caller.scopes, command.scope) &&
  !(command.refusesKeys && caller.viaKey);

/** The tools `caller` may run, in the one list's order; the rest are not listed at all. */
export const toolsFor = (caller: Caller): ReadonlyArray<Tool> =>
  commands.flatMap((command) => (mayRun(caller, command) ? [toolOf(command)] : []));
