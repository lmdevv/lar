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
every command as an MCP tool for Claude Code, Codex, and other agents, are described in the
[README](https://github.com/lmdevv/lar#cli).
