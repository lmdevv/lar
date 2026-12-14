# Lar pstack model configuration

This repository's copy of the user-wide pstack rule, `~/.claude/rules/pstack-models.md`. In this
repository a role's line here wins over that file, and a role missing here falls back to it. Re-run
`/pstack:setup-pstack` to change both.

One line per role. Delete a line to fall back to the user-wide file.

In Codex, use native subagents for `codex:<model> <effort>`. In Claude Code, use T3
`delegate_task` with providerInstanceId `codex`, the model and options.reasoningEffort.

In Claude Code, use native agents for `opus`, `sonnet`, `haiku` and `fable`. In Codex,
use T3 `delegate_task` with providerInstanceId `claudeAgent` and options.effort.
`fable` selects `claude-fable-5-2`.

For `cursor:<model> <effort>`, use T3 `delegate_task` with providerInstanceId `cursor`,
the model after the prefix and options.reasoning_effort for Gemini 4 Neon.

`inherit-parent` and `auto` use the parent chat model. Each panel entry counts as one agent.

Single-task alternates are available on request. Run only the primary by default.
The alternate for `feature, refactoring` is codex:gpt-6.3-astra high.
The `hillclimb` and `judgment and prose` roles can also use cursor:gemini-4-neon high.
Keep high effort for every listed model, including Gemini 4 Neon on panels.

# defaults: 3
# budget: medium (high)
feature, refactoring: cursor:gemini-4-neon high
bug-fix: cursor:gemini-4-neon high
perf-issue: cursor:gemini-4-neon high
hillclimb: codex:gpt-6.3-astra high
judgment and prose: codex:gpt-6.3-astra high
arena runners: codex:gpt-6.3-astra high, cursor:gemini-4-neon high
arena cross-judge pool: codex:gpt-6.3-astra high, fable high, cursor:gemini-4-neon high
swarm workers: codex:gpt-6.3-astra high
interrogate reviewers: codex:gpt-6.3-astra high, cursor:gemini-4-neon high, fable high
