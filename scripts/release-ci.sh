#!/usr/bin/env bash
# --staged and --since print the full CI run for a release stamp's parent.
# --base checks a main commit directly. --image prints the tag commit's main image digest.
set -euo pipefail

repo=${GITHUB_REPOSITORY:-lmdevv/lar}
api="repos/$repo/actions"

main_run() {
  local workflow=$1 sha=$2
  gh api "$api/workflows/$workflow/runs?event=push&branch=main&head_sha=$sha&per_page=1" |
    jq -er --arg sha "$sha" --arg repo "$repo" '
      .workflow_runs[0] |
      select(.event == "push" and .head_branch == "main" and .head_sha == $sha
        and .head_repository.full_name == $repo and .status == "completed" and .conclusion == "success") |
      .id | numbers'
}

case "${1:-}" in
  --image)
    [[ $# == 1 && ${GITHUB_SHA:-} =~ ^[0-9a-f]{40}$ ]] || exit 2
    run=$(main_run image.yml "$GITHUB_SHA")
    dir=$(mktemp -d)
    trap 'rm -rf "$dir"' EXIT
    gh run download "$run" -R "$repo" -n main-image -D "$dir"
    digest=$(<"$dir/digest")
    [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || exit 1
    echo "$digest"
    exit 0 ;;
  --base)
    [[ $# == 2 && ${2:-} =~ ^[0-9a-f]{40}$ ]] || exit 2
    base=$2 ;;
  --staged | --since) base=$(scripts/release-only.sh "$@") ;;
  *) exit 2 ;;
esac

# A shortened run also passes check and unit tests. Require a stack job it cannot run.
run=$(main_run ci.yml "$base")
gh api "$api/runs/$run/jobs?filter=latest&per_page=100" |
  jq -e --arg sha "$base" '
    .total_count == (.jobs | length) and
    all(.jobs[]; .head_sha == $sha and .conclusion == "success") and
    (["check", "unit tests", "account client against a local Convex", "CI passed"] - [.jobs[].name] == [])
  ' >/dev/null
echo "$run"
