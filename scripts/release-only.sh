#!/usr/bin/env bash
# Exits 0 and prints the full base commit SHA alone when a diff is an exact, complete, valid
# release manifest stamp: all tracked release manifests and only those, ordinary same-mode files,
# the same semantic version without build metadata, and exact bytes except the version fields.
# Exits nonzero with no stdout on anything else or any error.
#
#   scripts/release-only.sh --staged       compares HEAD to the git index
#   scripts/release-only.sh --since <ref>  compares the merge base of <ref> and HEAD to HEAD
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

usage() {
  echo "usage: scripts/release-only.sh --staged | --since <ref>" >&2
  exit 2
}

head="$(git rev-parse --verify HEAD)" || exit 1
case "${1:-}" in
  --staged)
    [[ $# -eq 1 ]] || usage
    base="$head"
    target=--cached
    ;;
  --since)
    [[ $# -eq 2 && -n "$2" ]] || usage
    ref="$(git rev-parse --verify --quiet --end-of-options "${2}^{commit}")" || exit 1
    base="$(git merge-base --all "$ref" "$head")" || exit 1
    target="$head"
    ;;
  *) usage ;;
esac
[[ "$base" =~ ^[0-9a-f]{40}([0-9a-f]{24})?$ ]] || exit 1

node - "$base" "$target" <<'EOF'
const { execFileSync } = require("node:child_process");

const [base, target] = process.argv.slice(2);
const git = (...args) => execFileSync("git", args, { stdio: ["ignore", "pipe", "ignore"] });
const fields = (...args) => git(...args).toString("utf8").split("\0").slice(0, -1);
const isManifest = (path) =>
  /^(?:apps\/(?:.*\/)?(?:package|app)\.json|packages\/(?:.*\/)?package\.json)$/su.test(path);
const semver =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][\dA-Za-z-]*))*)?$/u;
const serialize = (manifest) => `${JSON.stringify(manifest, null, 2)}\n`;

try {
  // Only same-mode modifications qualify, so the set of manifests must match the base tree.
  const remaining = new Set(fields("ls-tree", "-r", "-z", "--name-only", base).filter(isManifest));
  const refs = target === "--cached" ? ["--cached", base] : [base, target];
  const diff = fields("diff", "--raw", "--no-abbrev", "--no-renames", "-z", ...refs, "--");
  if (remaining.size === 0 || diff.length !== remaining.size * 2) process.exit(1);

  let version;
  for (let i = 0; i < diff.length; i += 2) {
    const match = /^:(100644|100755) \1 ([0-9a-f]+) ([0-9a-f]+) M$/u.exec(diff[i]);
    const path = diff[i + 1];
    if (!match || !remaining.delete(path)) process.exit(1);

    const before = git("cat-file", "blob", match[2]);
    const after = git("cat-file", "blob", match[3]);
    const manifest = JSON.parse(before.toString("utf8"));
    const owner = path.endsWith("/app.json") ? manifest.expo : manifest;
    if (typeof owner.version !== "string" || !Buffer.from(serialize(manifest)).equals(before)) {
      process.exit(1);
    }
    if (version === undefined) {
      const updated = JSON.parse(after.toString("utf8"));
      version = path.endsWith("/app.json") ? updated.expo.version : updated.version;
      if (typeof version !== "string" || !semver.test(version)) process.exit(1);
    }
    if (owner.version === version) process.exit(1);
    owner.version = version;
    if (!Buffer.from(serialize(manifest)).equals(after)) process.exit(1);
  }
} catch {
  process.exit(1);
}
EOF

printf '%s\n' "$base"
