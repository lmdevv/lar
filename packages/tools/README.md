# @lar-media/tools

Every command of the one command list as something to run by name, and as the agent tools both
MCP servers serve (ADR 0030). The CLI and the media service import it; neither imports the other,
and the SDK keeps no name-keyed way to call a command (ADR 0009).

| Entry point                           | What it holds                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `@lar-media/tools/command`            | `Command`, a command run by name: `prepare` decodes arguments with its schema into a `Call`      |
| `@lar-media/tools/generated/commands` | `coreCommands`, the core's commands with their schemas and SDK methods, written by the generator |
| `@lar-media/tools/error-report`       | `reportOf`, a failed call's `{ code, message, requestId }`, as `lar call` prints it              |
| `@lar-media/tools/tools`              | `Tool`, `Caller`, `Runner`, `toolsFor(caller)`, and `sessionRunner(session)`                     |
| `@lar-media/tools/mcp`                | `layer(caller, runner)`, the caller's tools on an Effect `McpServer`, with `protocols`           |

- A `Caller` is `{ scopes, viaKey, door }`: the scopes its session holds, whether an API key signed
  it in, and the door it came in at (`household` or `guest`). `toolsFor(caller)` keeps only the
  commands reachable as tools at that door (`reachesTool`) that the core would let it run
  (`holdsScope` and `isKeySession` in `@lar-media/contracts/command-access`).
- A `Runner` runs a command's `Call` as that caller and reports a failure as `lar call` does.
  `sessionRunner(session)` runs every call as one `Session` (an SDK `Platform` and the media
  service's URL); `lar mcp` wraps its connection the same way.
- `layer(caller, runner)` registers the caller's tools on an `McpServer`. `lar mcp` provides it with
  `McpServer.layerStdio`; a server per API key provides it with its own transport.
