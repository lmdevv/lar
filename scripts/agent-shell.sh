#!/usr/bin/env bash
# Gives an agent's shell the plain behavior that commands are written for. Claude Code runs this at
# the start of a session (.claude/settings.json) and loads what it writes to CLAUDE_ENV_FILE before
# every Bash command.
#
# A personal shell setup changes commands in ways an agent cannot see. zsh refuses a command whose
# glob matches nothing, so `grep -r x --include=*.ts` never runs. An alias can turn `ls` into a
# program that prints icons in file names, or `cat` into one that rejects cat's flags. Aliases of
# `rm`, `mv`, and `cp` stay, since people use them to keep files from being lost.
set -euo pipefail

[[ -n "${CLAUDE_ENV_FILE:-}" ]] || exit 0

cat >>"$CLAUDE_ENV_FILE" <<'EOF'
if [ -n "${ZSH_VERSION:-}" ]; then unsetopt nomatch; fi
unalias ls ll la l tree cat head tail less grep egrep find diff du df ps top 2>/dev/null || true
EOF
