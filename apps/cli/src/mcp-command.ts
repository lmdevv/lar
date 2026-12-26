/**
 * `lar mcp`: every command the signed-in person may run, as MCP tools on stdin and stdout, for an
 * agent that starts the CLI as its MCP server. It signs in as `lar call` does, once for the life of
 * the process, and writes nothing to stdout but protocol frames.
 */
import { NodeStdio } from "@effect/platform-node";
import { isKeySession } from "@lar-media/contracts/command-access";
import type { CallError } from "@lar-media/sdk/effect";
import * as McpTools from "@lar-media/tools/mcp";
import type { Caller, Runner } from "@lar-media/tools/tools";
import { ToolFailure } from "@lar-media/tools/tools";
import { Cause, Effect, Exit, Fiber, Layer } from "effect";
import { McpServer } from "effect/ai";

import packageJson from "../package.json" with { type: "json" };
import type { ConfigFileError, NotLoggedIn } from "./cli-errors";
import { reportOf } from "./cli-errors";
import { connect } from "./config";
import type { Connection } from "./config";
import type { ShortcutCommand } from "./invocation";
import { Outcome } from "./invocation";
import { ServerReleaseRead } from "./server-release";

/**
 * Who the connection is signed in as, by the core's own account of its session. `lar mcp` runs
 * where the person's own CLI runs, so its door is the household's.
 */
const callerOf = (
  connection: Connection,
): Effect.Effect<Caller, CallError | ConfigFileError | NotLoggedIn> =>
  connection.signedIn(connection.platform.core.auth.sessions.current({})).pipe(
    Effect.map((session): Caller => ({
      scopes: session.scopes,
      viaKey: isKeySession(session.kind),
      door: "household",
    })),
  );

/** Runs every tool's call as the connection, failing as `lar call` reports the same failure. */
const runnerOf = (connection: Connection): Runner => ({
  run: (call) =>
    connection
      .signedIn(call(connection))
      .pipe(Effect.mapError((error) => new ToolFailure(reportOf(error)))),
});

/**
 * Serves the caller's tools until the client closes stdin. The stdio server ends by interrupting
 * the fiber that started it, so it runs in a fiber of its own and its interruption is the end.
 *
 * Every tool is registered before the server reads its first message, since a client that asks at
 * once would otherwise hear of some of them only.
 */
const serve = Effect.fnUntraced(function* (caller: Caller, runner: Runner) {
  // `layerStdio` provides this same layer, and the memo map builds it once, so the server starts with
  // the registry that holds these tools.
  const tools = McpTools.layer(caller, runner).pipe(Layer.provide(McpServer.McpServer.layer));

  const server = McpServer.layerStdio({
    name: "lar",
    version: packageJson.version,
    protocols: McpTools.protocols,
    instructions: McpTools.instructions,
  }).pipe(Layer.provide(tools), Layer.provide(NodeStdio.layer));

  const exit = yield* Fiber.await(yield* Effect.forkChild(Layer.launch(server)));

  return yield* Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
    ? Effect.die(Cause.squash(exit.cause))
    : Effect.void;
});

/** `lar mcp`. */
export const mcpCommand: ShortcutCommand = {
  path: "mcp",
  usage: "",
  summary:
    "Serve every command you may run as MCP tools on stdin and stdout, for an agent such as Claude Code or Codex",
  does: "deletes",
  options: {},
  positionals: false,
  run: (invocation) =>
    Effect.gen(function* () {
      const connection = yield* connect(invocation.target, "required");
      const caller = yield* callerOf(connection);
      const release = yield* ServerReleaseRead;

      yield* Effect.forkScoped(release.warn(invocation.format));
      yield* serve(caller, runnerOf(connection));

      return Outcome.Printed();
    }),
};
