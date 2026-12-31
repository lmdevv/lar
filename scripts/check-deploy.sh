#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

failures=0
fail() {
  echo "check-deploy: $*" >&2
  failures=$((failures + 1))
}

pinned="$(<deploy/convex-backend.image)"
if ! [[ "$pinned" =~ ^ghcr\.io/convex/convex-backend:[^@[:space:]]+@sha256:[0-9a-f]{64}$ ]]; then
  fail "deploy/convex-backend.image must hold one image reference with a digest; got '$pinned'"
fi

dockerfile_image="$(sed -n 's/^ARG CONVEX_IMAGE=//p' deploy/image/Dockerfile)"
[[ "$dockerfile_image" == "$pinned" ]] ||
  fail "deploy/image/Dockerfile copies the Convex backend from '$dockerfile_image', not '$pinned'"

grep -qF 'deploy/convex-backend.image' scripts/dev-stack.sh ||
  fail "scripts/dev-stack.sh no longer reads deploy/convex-backend.image"
grep -qF '../deploy/convex-backend.image' nix/module.nix ||
  fail "nix/module.nix no longer reads deploy/convex-backend.image"

config_source="$(tr '\n' ' ' <apps/media/src/media-config.ts)"
mapfile -t config_names < <(
  grep -oE 'Config\.[A-Za-z]+\([^()]*"[A-Z][A-Z0-9_]+"' <<<"$config_source" |
    grep -oE '"[A-Z][A-Z0-9_]+"' | tr -d '"' | sort -u
)
config_reads="$(grep -oE 'yield\* Config\.' <<<"$config_source" | wc -l)"
((${#config_names[@]} == config_reads)) ||
  fail "parsed ${#config_names[@]} setting names but media-config.ts has $config_reads Config reads"

init=deploy/image/rootfs/app/bin/init
mapfile -t entrypoint_set < <(sed -n 's/^setting \([A-Z][A-Z0-9_]*\) .*/\1/p' "$init" | sort -u)
mapfile -t entrypoint_forwarded < <(
  sed -n '/^optional_settings=(/,/^)/p' "$init" | grep -oE '^ +[A-Z][A-Z0-9_]+' |
    tr -d ' ' | sort -u
)
((${#entrypoint_forwarded[@]} > 0)) || fail "found no optional_settings in $init"
image_fixed=(FFMPEG_PATH FFPROBE_PATH)

contains() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do [[ "$item" == "$needle" ]] && return 0; done
  return 1
}

for name in "${config_names[@]}"; do
  if ! contains "$name" "${entrypoint_set[@]}" "${entrypoint_forwarded[@]}" "${image_fixed[@]}"; then
    fail "$name (media-config.ts) is neither set nor passed on by $init"
  fi
  grep -qE "^ +${name} = |'${name}=%s" nix/module.nix || fail "$name (media-config.ts) is not set by nix/module.nix"
  grep -qF "\`${name}\`" apps/media/README.md || fail "$name (media-config.ts) is not in apps/media/README.md"
done

# Settings the image reads outside the media service, such as Caddy's.
image_settings=(LAR_TRUSTED_PROXIES)
for name in "${image_settings[@]}"; do
  grep -qE "^ +${name} = " nix/module.nix || fail "$name (the image's Caddy) is not set by nix/module.nix"
  grep -qF "{\$${name}}" deploy/image/rootfs/etc/caddy/Caddyfile || fail "$name is not read by the Caddyfile"
done

# An install deploys with nobody to answer Convex's questions, and one it asks stops the upgrade.
for file in deploy/image/rootfs/app/bin/init nix/module.nix; do
  grep -qE '^ *(lar-core-)?convex deploy --yes --skip-large-indexes-check ' "$file" ||
    fail "$file does not deploy the core with --yes --skip-large-indexes-check"
done

# Caddy reuses an idle connection to the media service for less time than the service keeps one,
# or it can send a request on a connection the service is closing. Every proxy to the service
# imports the one transport that says how long.
caddyfile=deploy/image/rootfs/etc/caddy/Caddyfile
service_idle="$(sed -n 's/^const IDLE_CONNECTION_TIMEOUT = Duration\.seconds(\([0-9]*\));$/\1/p' apps/media/src/http/http-server.ts)"
caddy_idle="$(sed -n '/^(media-service-transport) {$/,/^}$/s/^[[:space:]]*keepalive \([0-9]*\)s$/\1/p' "$caddyfile")"
if [[ -z "$service_idle" || -z "$caddy_idle" ]]; then
  fail "found no IDLE_CONNECTION_TIMEOUT in seconds in http-server.ts or no keepalive in seconds in the Caddyfile's (media-service-transport)"
elif ((caddy_idle >= service_idle)); then
  fail "Caddy reuses an idle media service connection for ${caddy_idle}s, not less than the service keeps it open (${service_idle}s)"
fi
read -r service_proxies with_transport < <(
  awk '
    /reverse_proxy \{\$LAR_SERVICE[:}]/ { proxies++; depth = 0; inside = 1 }
    inside {
      if ($0 ~ /^[[:space:]]*import media-service-transport$/) imports++
      depth += gsub(/\{/, "{") - gsub(/\}/, "}")
      if (depth <= 0) inside = 0
    }
    END { print proxies + 0, imports + 0 }
  ' "$caddyfile"
)
((service_proxies > 0 && service_proxies == with_transport)) ||
  fail "$((service_proxies - with_transport)) of the Caddyfile's $service_proxies proxies to the media service do not import media-service-transport"

settings_page=apps/docs/src/content/docs/settings.mdx
user_facing=(LIBRARY_ROOTS "${entrypoint_forwarded[@]}" "${image_settings[@]}")
for name in "${user_facing[@]}"; do
  grep -qE "^      ${name}: \\$\\{${name}:-\\}$" deploy/compose/compose.yaml ||
    fail "$name is passed on by init but compose.yaml lacks '${name}: \${${name}:-}'"
  grep -qE "^${name}=" deploy/compose/.env.example || fail "$name is not in deploy/compose/.env.example"
  grep -qE "^${name}=" .env.example || fail "$name is not in .env.example"
  grep -qF "\`${name}\`" "$settings_page" || fail "$name is not in $settings_page"
done

mapfile -t jellyfin_refs < <(
  git ls-files -z -- ':!*.md' |
    xargs -0 grep -ohE 'jellyfin/jellyfin:[0-9][0-9.]*(@sha256:[0-9a-f]{64})?' 2>/dev/null | sort -u
)
((${#jellyfin_refs[@]} > 0)) || fail "found no Jellyfin test image reference"
for ref in "${jellyfin_refs[@]}"; do
  [[ "$ref" == *@sha256:* ]] || fail "the Jellyfin test image '$ref' is not pinned by digest"
done
((${#jellyfin_refs[@]} <= 1)) || fail "the Jellyfin test image is referenced as: ${jellyfin_refs[*]}"

scripts/check-version.sh >/dev/null || fail "the workspace packages disagree on the release version"

demo_library="$(<deploy/demo-library/image)"
[[ "$(sed -n 's/^ *source: \(ghcr\.io\/lmdevv\/media-demo-library:.*\)$/\1/p' deploy/compose/compose.demo.yaml)" == "$demo_library" ]] ||
  fail "compose.demo.yaml does not mount deploy/demo-library/image ('$demo_library')"
hdr_library="$(<deploy/hdr-demo-library/image)"
[[ "$(sed -n 's/^FROM \(ghcr\.io\/lmdevv\/hdr-demo-library:[^ ]*\) AS hdr$/\1/p' deploy/demo-library/Dockerfile)" == "$hdr_library" ]] ||
  fail "deploy/demo-library/Dockerfile does not copy from deploy/hdr-demo-library/image ('$hdr_library')"

while IFS= read -r err; do
  [[ -n "$err" ]] && fail "$err"
done < <(
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const yaml = fs.readFileSync("pnpm-workspace.yaml", "utf8");
    const patterns = [];
    let inPackages = false;
    for (const rawLine of yaml.split(/\r?\n/)) {
      if (!inPackages) {
        if (/^packages:\s*(?:#.*)?$/.test(rawLine)) inPackages = true;
        continue;
      }
      if (/^\S/.test(rawLine)) break;
      const m = rawLine.match(/^\s+-\s+(.+?)\s*(?:#.*)?$/);
      if (!m) continue;
      let p = m[1].trim();
      if ((p.startsWith("\"") && p.endsWith("\"")) || (p.startsWith("\x27") && p.endsWith("\x27"))) p = p.slice(1, -1);
      if (p) patterns.push(p);
    }
    const workspaceDirs = new Set();
    for (const pattern of patterns) {
      const excluded = pattern.startsWith("!");
      const clean = excluded ? pattern.slice(1) : pattern;
      for (const match of fs.globSync(clean)) {
        const rel = match.replace(/\\/g, "/").replace(/\/+$/, "");
        if (!fs.existsSync(path.join(rel, "package.json"))) continue;
        if (excluded) workspaceDirs.delete(rel);
        else workspaceDirs.add(rel);
      }
    }
    const byName = new Map();
    const manifests = new Map();
    for (const dir of [...workspaceDirs].sort()) {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
      manifests.set(dir, pkg);
      if (typeof pkg.name === "string") byName.set(pkg.name, dir);
    }
    const transitiveDeps = (rootDir) => {
      const seen = new Set([rootDir]);
      const queue = [rootDir];
      const fields = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
      for (let i = 0; i < queue.length; i++) {
        const pkg = manifests.get(queue[i]);
        if (!pkg) continue;
        for (const field of fields) {
          const deps = pkg[field];
          if (!deps || typeof deps !== "object") continue;
          for (const name of Object.keys(deps)) {
            const depDir = byName.get(name);
            if (depDir && !seen.has(depDir)) {
              seen.add(depDir);
              queue.push(depDir);
            }
          }
        }
      }
      return seen;
    };
    const lines = fs.readFileSync("deploy/image/Dockerfile", "utf8").split(/\r?\n/);
    let stage = "";
    const depsManifests = new Set();
    const stageCopies = new Map();
    const stageFilters = new Map();
    for (const line of lines) {
      const from = line.match(/^FROM\s+.*\s+AS\s+(\S+)/);
      if (from) {
        stage = from[1];
        if (stage.startsWith("build-")) {
          stageCopies.set(stage, new Set());
          stageFilters.set(stage, new Set());
        }
        continue;
      }
      if (stage === "deps") {
        const copy = line.match(/^COPY\s+(\S+)\/package\.json\s+\1\/$/);
        if (copy) depsManifests.add(copy[1]);
      } else if (stage.startsWith("build-")) {
        const copy = line.match(/^COPY\s+(\S+)\s+\.\/\1$/);
        if (copy) stageCopies.get(stage).add(copy[1]);
        for (const m of line.matchAll(/--filter\s+(\S+)/g)) {
          stageFilters.get(stage).add(m[1]);
        }
      }
    }
    for (const dir of [...workspaceDirs].sort()) {
      if (!depsManifests.has(dir)) {
        console.log(`deploy/image/Dockerfile deps stage is missing COPY ${dir}/package.json ${dir}/`);
      }
    }
    for (const dir of [...depsManifests].sort()) {
      if (!workspaceDirs.has(dir)) {
        console.log(`deploy/image/Dockerfile deps stage copies ${dir}/package.json, which is not a workspace`);
      }
    }
    for (const [name, filters] of stageFilters) {
      const copies = stageCopies.get(name);
      for (const pkgName of filters) {
        const dir = byName.get(pkgName);
        if (!dir) continue;
        // Skip packages invoked only for exec tooling (such as esbuild from @lar-media/server in build-platform).
        if (name === "build-platform" && pkgName === "@lar-media/server") continue;
        for (const reqDir of [...transitiveDeps(dir)].sort()) {
          if (!copies.has(reqDir)) {
            console.log(`deploy/image/Dockerfile stage ${name} builds ${pkgName} without COPY ${reqDir} ./${reqDir}`);
          }
        }
      }
    }
  '
)

if ((failures > 0)); then
  exit 1
fi
echo "check-deploy: ok (${#config_names[@]} media settings, Convex backend $pinned)"
