# @lar-media/commands

The command list: every user, client, or agent action, declared once (ADR 0009). The generator
writes each command's Convex registration, its SDK method, its agent tool, its CLI command, and the
agent skill's reference from it.

To add a command:

1. Declare it in `src/<domain>.ts`, such as `query("core.server.info", { ... })`. The name maps to
   the Convex function `core/server:info`. A mutation or an action also declares `does`, what it
   can do, by the rules on `Does` in `src/command.ts`; a query reads.
2. Run `pnpm --filter @lar-media/commands generate`.
3. Write its handler in the Convex module the name maps to, such as
   `packages/platform/convex/core/server.ts`, by passing it to that module's `register` from
   `packages/platform/commands/`. `tsc` names a missing or mistyped handler.
4. For a new module, run `generate` again with the dev stack up (`scripts/dev-stack.sh up`), so it
   refreshes `packages/platform/convex/_generated`.

The SDK method, the agent tool, and the CLI command need no step of their own: `generate` writes
them into `packages/sdk/src/platform/generated/`, `packages/tools/src/generated/`, and
`apps/cli/src/generated/`, so `platform.core.server.info()`, the MCP tool `core_server_info`
(ADR 0030), and `lar auth server info` exist after the first run. The CLI path follows from the
name and the scope (ADR 0021): admin-scoped commands go under `lar admin`, the core's others under
`lar auth`, then the module's last segment and the function. `generate` refuses two commands on
one path.

The media service's own commands live in `packages/contracts/src/media-commands.ts`, each one
declaration with its summary, `does`, access, argument and result schemas, and route. `lar
commands` lists them as `media.<name>`, scope mapped to the core's scope names, and `lar call
media.<name>` runs them over HTTP. `generate` reads them too: it checks each name, `does`, and
scope, writes `apps/cli/skills/lar/references/media.md`, and refuses any command, core or media,
whose MCP tool name (dots as underscores) is not 1 to 64 letters, digits, and underscores or is
another command's.

Never edit `packages/platform/commands/`, `packages/sdk/src/platform/generated/`,
`packages/tools/src/generated/`, `apps/cli/src/generated/`, or `apps/cli/skills/lar/references/`,
and keep other files out of them. The generator owns all five, and
`pnpm --filter @lar-media/commands check` fails the commit when they drift from the list.
