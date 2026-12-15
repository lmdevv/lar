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
  service's, is one MCP tool, except the commands that open the server to the internet or handle
  OAuth consent. Four commands are tools only at the household's door ("Opening to the internet takes a
  person" below). A tool is named as the command with its dots as underscores:
  `music.playlists.create` is `music_playlists_create`. The full catalog is served; there is no
  search-and-describe step in front of it. The CLI's hand-written commands, such as
  `lar auth login`, are not tools. A command that takes a password or token is a tool: the CLI
  reads that argument from the environment or stdin, and over MCP it is an ordinary argument.
- **One table, two servers.** `@lar-media/tools` (`packages/tools`) holds the table. The generator
  writes each core command's schemas and SDK method there, and `@lar-media/contracts` lists the
  media service's. `lar call` and every tool decode arguments with the same schemas, run through
  the SDK's `Platform` (and its media command call for `media.*`), and encode results the same
  way. `lar mcp` serves the table over stdio for an agent on the same machine; the media service
  serves the same table at `/mcp` over HTTP, one server per key or OAuth grant, built with the same
  `layer(caller, runner)`.
- **The caller is a session.** A server's tools are those its caller may run, by the core's own
  rule (`holdsScope` and `isKeySession` in `@lar-media/contracts/command-access`, which the core's
  guards use too): the caller holds the command's scope, and an API key did not sign it in when the
  command refuses keys. Any other tool is not listed, and calling it answers as an unknown tool
  does. The core checks every call again. `lar mcp` runs as the CLI's saved sign-in or
  `LAR_CORE_API_KEY`. Over HTTP, the bearer token identifies a scoped API key or an OAuth grant.
- **Browser approval on the household address.** An MCP client can register a callback and open
  Lar for consent. The account holder chooses permissions and an expiry. The core binds the grant
  to the client and the household MCP resource. It uses the same permission checks and revocation
  list as manual keys. The guest address offers no OAuth endpoints, so it neither publishes the
  household address nor accepts household passwords.
- **Labels are hints.** `reads` is read-only. `adds` is not destructive. `edits` and `deletes` are
  destructive. The other two hints keep the protocol's defaults: not idempotent, open world. A
  client decides what to ask a person before a call; the server asks nothing.
- **Results are JSON text.** A tool answers its command's result as `lar call` prints it, in one
  text block, with no output schema. A failed command is a result with `isError` carrying the
  `{"error":{"code","message"}}` that `lar call` prints, so the agent can correct itself.
- **Off the internet by default.** `/mcp` answers on the home network and the tailnet. On the
  public address (the guest door: the guest address or Tailscale Funnel) it answers only while an
  admin lets agents in from the internet, and then only for a key whose own switch is on. Both
  start off; "Agents from the internet" below says how they hold.

## Two phases

- **Phase A, agent access.** Outside agents reach the whole server: the CLI and the skill, `lar
  mcp`, `/mcp`, and code mode through Executor over MCP, with the SDK published as a preview.
  `lar mcp`, the table, `/mcp` on the household's address, and agents from the internet are built;
  the published SDK follows.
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

## Agents from the internet

Added 2026-12-09 (ADS-505), from the owner's agent-access decisions (D4 and D4a).

- **Two switches, both on.** The admin setting, `core.server.agents.configure` (admin only, refuses
  keys), lives beside the guest-links setting and needs a guest address; clearing the address turns
  it off. Each API key has its own switch, which only the key's owner may turn on, while the setting
  is on (`apiKeys.setInternet`, refuses keys); `apiKeys.create` always makes a key that is off.
  Turning the setting off ends every key's switch, as it ends guest links (the setting's epoch, which
  each switch records): turned on again, it starts with every key off.
- **Opening to the internet takes a person.** A command declares where an agent may run it as a
  tool (`tool`): anywhere, at the household's door only, or never. The setting and a key's switch
  are never tools, for `lar mcp` and `/mcp` alike, so an agent cannot open the server through its
  tools; they stay `lar` commands and account-page switches. A restore and the three import
  commands are tools only at the household's door: a key used from the internet does not see them.
- **The door is in the pass.** The media service signs each sign-in pass for the door the request
  came in by, from the request's host as Caddy sets it, never from anything the caller sends. The
  core redeems a key with a guest-door pass only when the key's switch and the setting are on, and
  refuses it as it refuses a made-up key otherwise: same answer, a try spent, no session, no last
  use. `core.auth.sessions.current` answers whether the key may be used from the internet now, and
  the media service asks it on every request at the guest door, so either switch turned off ends
  public use on the next request while the household's door carries on.
- **The media service's own view is only for the 404.** It watches the setting and answers `/mcp`
  at the guest door with the same 404 as any unserved path while it is off, to every method and body,
  ahead of its other middleware; Caddy passes on only `POST` and `DELETE` there, and only to the path
  written `/mcp` exactly, before any decoding. At the guest door the route answers every other
  spelling its router reads as `/mcp`, such as `/%6Dcp`, as a path it has no route for. The core's
  checks above decide every key.
- **Entries by door.** A key's open entry is kept per door, so an entry opened from the household's
  door never answers the guest door.
- **Limits.** One sign-in budget per client address (an IPv6 /64) at each door, spent by sign-ins
  and by refused keys at `/mcp`, and at the guest door also by a working key whose person is past
  their budget or already holds 8 entries. Every per-address budget is kept per door, so nothing
  done at the guest door spends the household's. At the guest door, one person's keys share 120
  requests at once, then 2 a second, and 8 at a time. On both doors, 8 entries per person and 32 in
  all. `docs/security.md` says how the client address is found for each way of publishing the guest
  door.

## Consequences

- A new command is a new tool with no further work, and its label, scope, and key rule carry over.
- An agent sees about two hundred tools for an admin and fewer for a narrow key. A client that loads
  every tool's schema up front pays for that in context; a narrow key is the way to keep it small.
- Effect's MCP server is marked unstable; `effect/ai` is allowed in the three packages that use it:
  the tool table, the CLI, and the media service.
- A server's tool list is fixed when it starts, from the scopes its session holds then. The core
  checks every call, so a session of `lar mcp` that later loses access is refused at the call while
  its tools stay listed until the server starts again. `/mcp` asks the core about the key's session
  on every request. A revoked key gets 401. An OAuth refresh keeps the MCP session when the grant,
  person, door and scopes still match. Tools run with the core session for the token on that request.

## Alternatives rejected

- No MCP server, as ADR 0021 had it. Executor and other MCP-only clients could not reach Lar.
- A few search and describe tools in front of the catalog. The owner chose the full catalog; a
  client that wants search can add it.
- The table in the SDK. ADR 0009 and ADR 0021 rejected a public, name-keyed way to call a command
  on the SDK; the table is a private package the CLI and the media service share.
- Hand-written tools. They would drift from the command list.
- Listing every tool and refusing at call time. An agent would plan with tools it cannot use.
