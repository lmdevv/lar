#!/usr/bin/env bash
# Finds comments that turn a check off in TypeScript and JavaScript: oxlint-disable and
# eslint-disable in any form, @ts-ignore, @ts-expect-error, and @ts-nocheck. Prints each match and
# exits 1 when any is found, 0 when none is. Fix the code instead, or report the rule.
#
#   scripts/check-suppressions.sh <path>...
#
# For a path inside this checkout it reads the files git tracks or would track; for any other path
# it reads every file. Generated Convex code, node_modules, the .repos reference clones, and
# vendored copies (any folder holding an UPSTREAM.md) are skipped.
set -euo pipefail

if [[ $# -eq 0 ]]; then
  echo "usage: scripts/check-suppressions.sh <path>..." >&2
  exit 2
fi

pattern='(oxlint|eslint)-disable|@ts-(ignore|expect-error|nocheck)'
source_file='\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|astro)$'
skipped='(^|/)(node_modules|\.repos|convex/_generated)/'

files="$(mktemp)"
trap 'rm -f "$files"' EXIT

for path in "$@"; do
  [[ -e "$path" ]] || {
    echo "check-suppressions: $path: no such file or directory" >&2
    exit 2
  }
  git ls-files -z --cached --others --exclude-standard -- "$path" >>"$files" 2>/dev/null ||
    find "$path" \( -name node_modules -o -name .git -o -name .repos \) -prune -o -type f -print0 >>"$files"
done

mapfile -d '' listed < <(sort -zu "$files")

vendored=()
for file in "${listed[@]}"; do
  if [[ "${file##*/}" == UPSTREAM.md ]]; then vendored+=("${file%UPSTREAM.md}"); fi
done

sources=()
for file in "${listed[@]}"; do
  [[ -f "$file" && ! -L "$file" && "$file" =~ $source_file && ! "$file" =~ $skipped ]] || continue
  for folder in "${vendored[@]}"; do [[ "$file" == "$folder"* ]] && continue 2; done
  sources+=("$file")
done

((${#sources[@]} > 0)) || exit 0

matches="$(printf '%s\0' "${sources[@]}" | { xargs -0 grep -HnE -- "$pattern" || [[ $? -eq 123 ]]; })"

if [[ -n "$matches" ]]; then
  printf '%s\n' "$matches"
  echo "check-suppressions: $(wc -l <<<"$matches") comments turn a check off; fix the code or report the rule" >&2
  exit 1
fi
