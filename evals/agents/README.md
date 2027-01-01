# Agent evals

Small tasks taken from real agent sessions that went wrong in this repository. Each one runs Claude
Code itself in a sandbox, with this repository's `AGENTS.md`, skills, hooks, and scripts, and checks
what the agent did.

```bash
node evals/agents/run.ts --cases short-status --runs 1      # one case, once
node evals/agents/run.ts --runs 3                           # every case, three times
node evals/agents/run.ts --tooling main --label before      # the same with main's tooling
node evals/agents/replay.ts --save && node evals/agents/replay.ts   # real sessions, see below
```

It needs Linux, systemd, Nix or `bwrap` and `pasta`, and a signed-in `claude`. Runs use that
sign-in's plan. A full pass of three runs costs about 5 to 8% of a weekly Max limit, so pick cases
with `--cases` while you iterate.

## Change something and measure it

| To change                       | Edit                                                            |
| ------------------------------- | --------------------------------------------------------------- |
| Rules, skills, hooks, scripts   | The real files: `AGENTS.md`, `.agents/`, `.claude/`, `scripts/` |
| The system prompt               | `env/system-prompt.md`, appended to Claude Code's own           |
| Anything in the agent's home    | Files under `env/home/`, copied over it                         |
| The task, its files, its grader | `cases/<name>.ts`                                               |

`--tooling` takes a folder or a git ref, so two versions can run side by side. `--env` takes another
copy of `env/`. Change one thing at a time, and compare at least three runs.

`--profile live` gives the agent this machine's own rules, skills, plugins, and project memory.
`--profile bare` gives it only the sign-in and the shell, which is what a new contributor has. A
failure that shows only in `bare` is a lesson that lives in someone's private memory.

## Read the result

A cell passes when all its checks pass. The summary also counts shell traps over every case: commands
lost to the machine's shell setup, such as a glob that zsh refused. Results, with full transcripts,
are in `~/.cache/lar-agent-evals/results`. After changing a grader, `--regrade <results folder>`
scores the same transcripts again at no cost.

Read a few transcripts before trusting a score. A failing cell can be a wrong fixture.

## Real sessions

`replay.ts --save` looks through this machine's Claude Code sessions for the failures in
`src/failures.ts` and saves each session up to the step before. `replay.ts` resumes them and counts
how often the agent fails again. Tools are refused, so only the next step is measured. That suits
final replies; an agent resumed in the middle of a task looks around first.

`replay.ts --save` also picks long sessions in which the agent had got used to skipping hooks or to
typechecking around the cache. `run.ts --deep` starts each run of a case inside one of them, so the
task arrives late in a long conversation, as most real ones do. Tune on `--half a` and confirm on
`--half b`.

Saved sessions hold private work. They stay in `~/.cache` and must never be committed.

## The sandbox

Each cell sees the commit in `base-commit` with the tooling laid over it, its own home, and its own
process and network namespace. It reaches the network, but not this machine's loopback, sockets, keys, or
Docker. A service here that listens on every interface is on that network, so a cell can reach it. `gh` and other programs with outside effects are stand-ins a case defines.
