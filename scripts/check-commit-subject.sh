#!/usr/bin/env bash
# Checks a commit subject or a pull request title, whose text a squash merge makes the subject,
# against `type(scope): summary`: a type below, an optional scope, and a summary that starts in
# lowercase. Exits 1 with the reason when it doesn't match, 0 when it does.
#
#   scripts/check-commit-subject.sh <message file>   the commit-msg hook: the message's first line
#   scripts/check-commit-subject.sh -                the first line of stdin, such as a PR title
#
# Comment lines and blank lines before the subject are skipped, as git skips them. Subjects git
# writes itself pass: merges, reverts, and fixup!, squash!, and amend! commits.
set -euo pipefail

types="feat|fix|chore|docs|test|refactor|migrate|update|perf|build|ci"

if [[ $# -ne 1 ]]; then
  echo "usage: scripts/check-commit-subject.sh <message file> | -" >&2
  exit 2
fi

subject="$(grep -m1 -vE '^(#|[[:space:]]*$)' -- "$1" || true)"

if [[ "$subject" =~ ^(${types})(\([^()]+\))?:\ [a-z] ]] ||
  [[ "$subject" =~ ^(Merge\ |Revert\ \"|(fixup|squash|amend)!\ ) ]]; then
  exit 0
fi

echo "check-commit-subject: \"$subject\" is not type(scope): summary" >&2
echo "  type is one of ${types//|/, }; the scope is optional; the summary starts in lowercase" >&2
exit 1
