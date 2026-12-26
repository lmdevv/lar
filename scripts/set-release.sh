#!/usr/bin/env bash
# Stamps the checkout as another release: writes the version into every manifest
# scripts/check-version.sh reads, so the image, the CLI, and the apps built from it report that
# release. Then prints what check-version.sh reads back. A version check-version.sh refuses leaves
# every manifest as it was.
#
#   scripts/set-release.sh 0.99.0
set -euo pipefail

cd "$(dirname "$0")/.."

version="${1:?usage: scripts/set-release.sh <version>}"

# The same manifests check-version.sh reads, from a command substitution so a git failure stops here.
tracked="$(git ls-files -- ':(glob)apps/**/package.json' ':(glob)packages/**/package.json' ':(glob)apps/**/app.json')"
manifests=()
# macOS runs this with bash 3.2, which has no mapfile.
while IFS= read -r path; do manifests+=("$path"); done <<<"$tracked"

kept="$(mktemp -d)"
trap 'rm -rf "$kept"' EXIT
tar -cf "$kept/manifests.tar" "${manifests[@]}"

node - "$version" "${manifests[@]}" <<'EOF'
const { readFileSync, writeFileSync } = require("node:fs");

const [version, ...manifests] = process.argv.slice(2);

for (const path of manifests) {
  const manifest = JSON.parse(readFileSync(path, "utf8"));

  if (path.endsWith("/app.json")) manifest.expo.version = version;
  else manifest.version = version;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}
EOF

if ! scripts/check-version.sh; then
  tar -xf "$kept/manifests.tar"
  exit 1
fi
