#!/usr/bin/env bash
# Waits until ci.yml's push run on main passes for $GITHUB_SHA. Fails when that run fails or does not
# finish in time. The release workflows call it with GH_TOKEN and GH_REPO set.
set -euo pipefail

deadline=$((SECONDS + 80 * 60))
while true; do
  runs="$(gh run list --workflow ci.yml --event push --branch main --commit "$GITHUB_SHA" \
    --json status,conclusion,url)"
  passed="$(jq -c '[.[] | select(.status == "completed" and .conclusion == "success")][0] // empty' <<<"$runs")"
  if [ -n "$passed" ]; then
    echo "ci.yml passed for $GITHUB_SHA: $(jq -r .url <<<"$passed")" | tee -a "$GITHUB_STEP_SUMMARY"
    exit 0
  fi
  pending="$(jq -c '[.[] | select(.status != "completed")][0] // empty' <<<"$runs")"
  if [ -z "$pending" ]; then
    failed="$(jq -c '.[0] // empty' <<<"$runs")"
    if [ -n "$failed" ]; then
      conclusion="$(jq -r .conclusion <<<"$failed")"
      url="$(jq -r .url <<<"$failed")"
      echo "::error::ci.yml for $GITHUB_SHA ended $conclusion ($url). Rerun it, then this workflow."
      exit 1
    fi
  fi
  if [ "$SECONDS" -ge "$deadline" ]; then
    echo "::error::ci.yml for $GITHUB_SHA did not finish in time${pending:+ ($(jq -r .url <<<"$pending"))}."
    exit 1
  fi
  sleep 30
done
