# @lmdevv/lar

The `lar` command line for a self-hosted Lar server: everything the apps can do, for people
and agents, with JSON output by default.

```sh
npm install -g @lmdevv/lar
lar auth login --server http://nas.tailnet.ts.net:8080/convex --username <you>
lar movies titles list --human
```

Each release ships the CLI with the same version as the server. Other installs (the release
binaries, Nix, Home Manager), the agent skill in `skills/lar/SKILL.md`, and `lar mcp`, which serves
every command as an MCP tool for Claude Code, Codex, and other agents, are described in the docs:
[Command line](https://lar-docs.lmdev.workers.dev/command-line/) and [Connect an agent](https://lar-docs.lmdev.workers.dev/agents/).

## Script with the Promise SDK

Run `npm install @lmdevv/lar` in a Node.js 22+ project. The SDK is a preview and may change
until v1.x. In a `.mjs` file, reuse your CLI sign-in or set `LAR_CORE_URL` and
`LAR_CORE_API_KEY` in the environment.

```js
import { withLar } from "@lmdevv/lar/sdk";

const results = await withLar((lar) => lar.music.library.search({ query: "rain", limit: 10 }));
console.log(results.tracks.map((track) => track.title));
```

For one shell command, run `lar call music.library.search --json '{"query":"rain","limit":10}'`.
For several calls, [use one callback](https://lar-docs.lmdev.workers.dev/agents/#write-a-script-with-claude-code-or-codex)
to share a session.
