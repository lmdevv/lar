# 0030. Agents reach every command over MCP, as the person who connects them

- Status: Accepted, 2026-12-09. Supersedes ADR 0021's rejection of an MCP server; the rest of ADR
  0021 stands.
- Decisions: the owner's agent-access plan of 2026-12-07 and 2026-12-08 (ADS-477, ADS-357)

## Context

ADR 0021 gave agents the CLI and the skill and rejected an MCP server. Two things changed. The owner
wants outside agents to do the household's admin work, such as adding libraries, fixing metadata,
and managing people, instead of building an admin screen for each job. And Executor, which the
owner uses to run agents, reaches a server only over MCP: an agent there cannot run `lar`.

Every command already has one declaration (ADR 0009), a label for what it does (`reads`, `adds`,
`edits`, or `deletes`), the scope it needs, and whether it refuses API keys. The CLI's `lar call`
already runs any command by name with its own argument and result schemas.

## Decision

- **One tool per command.** Every command of the one command list, the core's and the media
  service's, is one MCP tool named as the command with its dots as underscores:
  `music.playlists.create` is `music_playlists_create`. The full catalog is served; there is no
  search-and-describe step in front of it. The CLI's hand-written commands, such as
  `lar auth login`, are not tools. A command that takes a password or token is a tool: the CLI
  reads that argument from the environment or stdin, and over MCP it is an ordinary argument.
- **One table, two servers.** `@lar-media/tools` (`packages/tools`) holds the table. The generator
  writes each core command's schemas and SDK method there, and `@lar-media/contracts` lists the
  media service's. `lar call` and every tool decode arguments with the same schemas, run through
  the SDK's `Platform` (and its media command call for `media.*`), and encode results the same
  way. `lar mcp` serves the table over stdio for an agent on the same machine; the media service
  serves the same table at `/mcp` over HTTP, one server per API key, built with the same
  `layer(caller, runner)`.
- **The caller is a session.** A server's tools are those its caller may run, by the core's own
  rule (`holdsScope` and `isKeySession` in `@lar-media/contracts/command-access`, which the core's
  guards use too): the caller holds the command's scope, and an API key did not sign it in when the
  command refuses keys. Any other tool is not listed, and calling it answers as an unknown tool
  does. The core checks every call again. `lar mcp` runs as the CLI's saved sign-in or
  `LAR_CORE_API_KEY`; `/mcp` runs as the scoped API key the request carries as its bearer token, so
  the admin decides what an agent reaches by the scopes the key holds.
- **Labels are hints.** `reads` is read-only. `adds` is not destructive. `edits` and `deletes` are
  destructive. The other two hints keep the protocol's defaults: not idempotent, open world. A
  client decides what to ask a person before a call; the server asks nothing.
- **Results are JSON text.** A tool answers its command's result as `lar call` prints it, in one
  text block, with no output schema. A failed command is a result with `isError` carrying the
  `{"error":{"code","message"}}` that `lar call` prints, so the agent can correct itself.
- **Off the internet by default.** `/mcp` answers on the home network and the tailnet. On the
  public address it answers only for a key whose "usable from the internet" switch is on, which is
  off when a key is made. Until that switch is built, the public address (the guest door: the guest
  address or Tailscale Funnel) answers 404 for `/mcp`.

## Two phases

- **Phase A, agent access.** Outside agents reach the whole server: the CLI and the skill, `lar
  mcp`, `/mcp`, and code mode through Executor over MCP, with the SDK published as a preview.
  `lar mcp`, the table, and `/mcp` on the household's address are built; the internet switch and
  the published SDK follow.
- **Phase B, Larry.** Lar's own assistant reuses the same tools as the person who talks to it. The
  owner settled these, and none is built yet:
  - one service, separated by identity: the core creates a grant per person, with the scopes the
    admin picks;
  - one continuous private chat per person, with a running summary and a way to clear it, and
    memory per person;
  - the admin connects one model for everyone and sets monthly caps, and cannot read anyone's
    chats or memory;
  - kids and guests are off by default;
  - Larry asks before a delete and nothing else, and a person may turn that off when the admin
    allows it; every action it takes shows in the chat.

## Consequences

- A new command is a new tool with no further work, and its label, scope, and key rule carry over.
- An agent sees about two hundred tools for an admin and fewer for a narrow key. A client that loads
  every tool's schema up front pays for that in context; a narrow key is the way to keep it small.
- Effect's MCP server is marked unstable; `effect/ai` is allowed in the three packages that use it:
  the tool table, the CLI, and the media service.
- A server's tool list is fixed when it starts, from the scopes its session holds then. The core
  checks every call, so a session of `lar mcp` that later loses access is refused at the call while
  its tools stay listed until the server starts again. `/mcp` asks the core about the key's session
  on every request and drops the key's server once the session or key has ended, so a revoked key
  gets 401, never its old list.

## Alternatives rejected

- No MCP server, as ADR 0021 had it. Executor and other MCP-only clients could not reach Lar.
- A few search and describe tools in front of the catalog. The owner chose the full catalog; a
  client that wants search can add it.
- The table in the SDK. ADR 0009 and ADR 0021 rejected a public, name-keyed way to call a command
  on the SDK; the table is a private package the CLI and the media service share.
- Hand-written tools. They would drift from the command list.
- Listing every tool and refusing at call time. An agent would plan with tools it cannot use.
