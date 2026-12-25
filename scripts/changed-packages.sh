#!/usr/bin/env bash
# Maps a diff to the workspaces it affects, and runs typecheck, lint, or test on just those.
#
#   scripts/changed-packages.sh --staged [task]       the staged changes
#   scripts/changed-packages.sh --since <ref> [task]  changes from the merge base of <ref> to HEAD
#   scripts/changed-packages.sh --all [task]          every workspace
#   scripts/changed-packages.sh - [task]              changed paths read from stdin, one per line
#
# With no task it prints each affected workspace directory on its own line: `.` for the root
# workspace, then its packages. A change inside a package affects that package
# and every package that depends on it. A change to the root workspace affects every package.
#
# With a task it runs `pnpm <task>` over the affected packages of the root workspace, over the whole
# workspace when `.` is affected, or not at all. Arguments after `test` go to Vitest, such as
# `--project other`.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

usage() {
  echo "usage: scripts/changed-packages.sh --staged | --since <ref> | --all | - [typecheck | lint | test [vitest arguments]]" >&2
  exit 2
}

nonempty_lines() { [[ -z "$1" ]] || printf '%s\n' "$1"; }

# Prints one line per workspace: `<dir>\t<space-separated direct dependents>`. Reading
# pnpm-workspace.yaml and package.json files directly computes the workspace graph in one process.
workspace_graph() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const root = JSON.parse(fs.readFileSync("package.json", "utf8"));
    const yaml = fs.readFileSync("pnpm-workspace.yaml", "utf8");
    const patterns = [];
    let inPackages = false;
    for (const rawLine of yaml.split(/\r?\n/)) {
      if (!inPackages) {
        if (/^packages:\s*(?:#.*)?$/.test(rawLine)) inPackages = true;
        continue;
      }
      if (/^\S/.test(rawLine)) break;
      const match = rawLine.match(/^\s+-\s+(.+?)\s*(?:#.*)?$/);
      if (!match) continue;
      let pattern = match[1].trim();
      if (
        (pattern.startsWith("\"") && pattern.endsWith("\"")) ||
        (pattern.startsWith("\x27") && pattern.endsWith("\x27"))
      ) {
        pattern = pattern.slice(1, -1);
      }
      if (pattern) patterns.push(pattern);
    }
    if (patterns.length === 0) {
      console.error("changed-packages: no workspace packages patterns in pnpm-workspace.yaml");
      process.exit(1);
    }
    const dirs = new Set();
    for (const pattern of patterns) {
      const excluded = pattern.startsWith("!");
      const clean = excluded ? pattern.slice(1) : pattern;
      for (const match of fs.globSync(clean)) {
        const rel = match.replace(/\\/g, "/").replace(/\/+$/, "");
        if (!fs.existsSync(path.join(rel, "package.json"))) continue;
        if (excluded) dirs.delete(rel);
        else dirs.add(rel);
      }
    }
    const sorted = [...dirs].sort();
    if (sorted.length === 0) {
      console.error("changed-packages: no workspaces matched pnpm-workspace.yaml");
      process.exit(1);
    }
    const byName = new Map();
    const manifests = new Map();
    for (const dir of sorted) {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      manifests.set(dir, pkg);
      if (typeof pkg.name === "string") byName.set(pkg.name, dir);
    }
    const dependents = new Map(sorted.map((dir) => [dir, new Set()]));
    const depFields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
    for (const field of depFields) {
      const deps = root[field];
      if (!deps || typeof deps !== "object") continue;
      for (const name of Object.keys(deps)) {
        const depDir = byName.get(name);
        if (!depDir) continue;
        for (const dir of sorted) {
          if (dir !== depDir) dependents.get(depDir).add(dir);
        }
      }
    }
    for (const [dir, pkg] of manifests) {
      for (const field of depFields) {
        const deps = pkg[field];
        if (!deps || typeof deps !== "object") continue;
        for (const name of Object.keys(deps)) {
          const depDir = byName.get(name);
          if (depDir && depDir !== dir) dependents.get(depDir).add(dir);
        }
      }
    }
    for (const dir of sorted) {
      console.log(`${dir}\t${[...dependents.get(dir)].sort().join(" ")}`);
    }
  '
}

route() {
  local path="$1" dir
  for dir in "${packages[@]}"; do
    if [[ "$path" == "$dir"/* ]]; then
      echo "$dir"
      return
    fi
  done
  case "$path" in
    .github/workflows/ci.yml | .github/actions/*) echo . ;;
    scripts/changed-packages.sh | scripts/ios-apps.sh | scripts/release-only.sh) echo . ;;
    scripts/release-ci.sh) echo . ;;
    nix/* | scripts/check-sandbox.sh) echo apps/media ;;
    scripts/dev-stack.sh | deploy/convex-backend.image | deploy/functions-hash.sh) echo packages/platform ;;
    scripts/check-version.sh) echo apps/cli ;;
    docs/* | *.md | LICENSE | .env.example | .gitignore | .dockerignore | deploy/* | scripts/*.sh) ;;
    .github/* | .agents/* | .claude/* | skills-lock.json | knip.json | .oxfmtrc.json | lefthook.yml) ;;
    *) echo . ;;
  esac
}

mode="${1:-}"
[[ $# -eq 0 ]] || shift
if [[ "$mode" == --since ]]; then
  [[ $# -gt 0 ]] || usage
  since="$1"
  shift
fi
task="${1:-}"
[[ $# -eq 0 ]] || shift
extra=("$@")
case "$task" in "" | typecheck | lint) ((${#extra[@]} == 0)) || usage ;; test) ;; *) usage ;; esac

# Command substitutions, not process substitutions, so a failing git or workspace-graph call stops
# the script instead of reading as an empty diff.
case "$mode" in
  --staged) changed="$(git diff --cached --name-only --no-renames)" ;;
  --since) changed="$(git diff --name-only --no-renames "$since...HEAD")" ;;
  --all) changed="" ;;
  -) changed="$(cat)" ;;
  *) usage ;;
esac
graph="$(workspace_graph)"
packages=()
declare -A direct_dependents=()
while IFS=$'\t' read -r dir deps; do
  [[ -n "$dir" ]] || continue
  packages+=("$dir")
  direct_dependents["$dir"]="$deps"
done <<<"$graph"

if [[ "$mode" == --all ]]; then
  routed=(.)
else
  mapfile -t paths < <(nonempty_lines "$changed")
  mapfile -t routed < <(for path in "${paths[@]}"; do route "$path"; done | sort -u)
fi

whole=false
seeds=()
for dir in "${routed[@]}"; do
  case "$dir" in
    .) whole=true ;;
    *) seeds+=("$dir") ;;
  esac
done

if $whole; then
  affected=("${packages[@]}")
elif ((${#seeds[@]} > 0)); then
  declare -A seen=()
  queue=("${seeds[@]}")
  for dir in "${seeds[@]}"; do seen["$dir"]=1; done
  for ((i = 0; i < ${#queue[@]}; i += 1)); do
    cur="${queue[i]}"
    for dep in ${direct_dependents["$cur"]:-}; do
      if [[ -z "${seen[$dep]:-}" ]]; then
        seen["$dep"]=1
        queue+=("$dep")
      fi
    done
  done
  mapfile -t affected < <(printf '%s\n' "${!seen[@]}" | sort)
else
  affected=()
fi

# Bound local concurrency so concurrent agent hooks do not oversubscribe CPU or RAM; CI runners
# run one job at a time and stay uncapped unless the caller sets an explicit override.
turbo_concurrency="${TURBO_CONCURRENCY:-}"
if [[ -z "$turbo_concurrency" && -z "${CI:-}" ]]; then
  turbo_concurrency=4
fi
oxlint_threads="${OXLINT_THREADS:-}"
if [[ -z "$oxlint_threads" && -z "${CI:-}" ]]; then
  oxlint_threads=4
fi

run_typecheck() {
  local args=()
  [[ -z "$turbo_concurrency" ]] || args+=("--concurrency=${turbo_concurrency}")
  if [[ -n "$turbo_concurrency" && -z "${GOMAXPROCS:-}" ]]; then
    export GOMAXPROCS="$turbo_concurrency"
  fi
  if (($# == 0)); then
    node_modules/.bin/turbo run typecheck ${args[@]+"${args[@]}"} && pnpm exec tsc --noEmit -p scripts
  else
    exec node_modules/.bin/turbo run typecheck ${args[@]+"${args[@]}"} "$@"
  fi
}

run_lint() {
  local args=()
  [[ -z "$oxlint_threads" ]] || args+=("--threads=${oxlint_threads}")
  if [[ -n "$oxlint_threads" && -z "${GOMAXPROCS:-}" ]]; then
    export GOMAXPROCS="$oxlint_threads"
  fi
  exec pnpm lint ${args[@]+"${args[@]}"} "$@"
}

if [[ -z "$task" ]]; then
  if $whole; then echo .; fi
  if ((${#affected[@]} > 0)); then printf '%s\n' "${affected[@]}"; fi
elif $whole; then
  case "$task" in
    typecheck) run_typecheck ;;
    lint) run_lint ;;
    test) exec pnpm test "${extra[@]}" ;;
  esac
elif ((${#affected[@]} == 0)); then
  echo "$task: skipped, no package changed"
else
  echo "$task: ${affected[*]}"
  case "$task" in
    typecheck) run_typecheck "${affected[@]/#/--filter=./}" ;;
    lint) run_lint "${affected[@]}" ;;
    test) exec pnpm test "${affected[@]/%//}" "${extra[@]}" ;;
  esac
fi
