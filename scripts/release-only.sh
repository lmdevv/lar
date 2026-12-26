#!/usr/bin/env bash
# Exits 0 when HEAD is exactly what scripts/set-release.sh makes of <base>, so the diff is a release
# stamp and nothing else. It runs <base>'s own copy of that script.
#
#   scripts/release-only.sh <base>
set -euo pipefail

base="${1:?usage: scripts/release-only.sh <base>}"

cd "$(dirname "$0")/.."

version="$(scripts/check-version.sh)"
head="$(git rev-parse --verify HEAD)"
scratch="$(mktemp -d)"
trap 'git worktree remove --force "$scratch/base" 2>/dev/null || true; rm -rf "$scratch"' EXIT

git worktree add --quiet --detach "$scratch/base" "$base"
"$scratch/base/scripts/set-release.sh" "$version" >/dev/null
git -C "$scratch/base" diff --quiet "$head"
