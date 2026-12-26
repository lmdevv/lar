#!/usr/bin/env bash
# Runs the media service's tests (with real ffmpeg: encoders started, released, restarted, and
# closed, library scans, backups, downloads, subtitles burned in; and real heif-dec and exiftool)
# under the system call sandbox nix/module.nix gives lar-server.service, on the Node, ffmpeg, photo
# tools, and fonts that unit runs. A system call the filter denies, such as the fchown inside
# libuv's copyfile, kills the process here instead of failing one call, so the run fails on any
# denied call the service or a tool makes.
#
#   scripts/check-sandbox.sh                                  # every media test
#   scripts/check-sandbox.sh apps/media/src/playback          # some test files or folders
#
# Needs Nix with flakes and a systemd user manager (`systemd-run --user`). The filter, Node, and
# tools are the module's own, read with `nix eval`; group contents such as @system-service come
# from the host's systemd.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

fail() {
  echo "check-sandbox: $*" >&2
  exit 1
}

module() {
  cat <<EOF
let
  flake = builtins.getFlake "git+file://$root";
  inherit (flake.inputs.nixpkgs) lib;
  evaluated = lib.nixosSystem {
    system = builtins.currentSystem;
    modules = [
      flake.nixosModules.default
      {
        boot.isContainer = true;
        system.stateVersion = "26.05";
        services.lar = { enable = true; libraryDirs = [ "/srv/media/movies" ]; };
      }
    ];
  };
  inherit (evaluated) config;
  onPath = name: lib.getBin (
    lib.findFirst (p: lib.hasInfix name (lib.getName p)) (throw "lar-server.service has no \${name} on its path")
      config.systemd.services.lar-server.path
  );
in
$1
EOF
}

built_all() {
  nix build --no-link --impure --expr "$(module '[
    config.services.lar.package.nodejs
    (lib.getBin config.services.lar.ffmpegPackage)
    (onPath "util-linux")
    (onPath "libheif")
    (onPath "ExifTool")
    config.systemd.services.lar-server.environment.FONTCONFIG_FILE
  ]')" >/dev/null
}

# Cache the evaluated sandbox settings and Nix store paths by the hash of this script and the flake
# and Nix module inputs. Any change to those files invalidates the entry, and missing store paths
# or unreadable metadata force a fresh evaluation and realization.
cache_key="$(
  {
    uname -ms
    for file in scripts/check-sandbox.sh flake.nix flake.lock deploy/convex-backend.image; do
      printf '%s\n' "$file"
      sha256sum "$file"
    done
    while IFS= read -r -d '' file; do
      printf '%s\n' "$file"
      sha256sum "$file"
    done < <(find nix -type f -print0 | LC_ALL=C sort -z)
  } | sha256sum | cut -c1-16
)"
cache_dir="${XDG_CACHE_HOME:-$HOME/.cache}/lar-check-sandbox"
cache_file="$cache_dir/${cache_key}.txt"

eval_sandbox() {
  nix eval --raw --impure --expr "$(module '
    let
      sandbox = builtins.intersectAttrs {
        NoNewPrivileges = null;
        SystemCallArchitectures = null;
        SystemCallFilter = null;
        RestrictAddressFamilies = null;
        RestrictNamespaces = null;
        RestrictRealtime = null;
        RestrictSUIDSGID = null;
        LockPersonality = null;
        MemoryDenyWriteExecute = null;
      } config.systemd.services.lar-server.serviceConfig;
    in
    builtins.concatStringsSep "\n" [
      "${config.services.lar.package.nodejs}"
      "${lib.getBin config.services.lar.ffmpegPackage}"
      "${onPath "util-linux"}"
      "${onPath "libheif"}"
      "${onPath "ExifTool"}"
      "${config.systemd.services.lar-server.environment.FONTCONFIG_FILE}"
      (builtins.toJSON sandbox)
    ]
  ')"
}

# Reads what eval_sandbox prints, one value a line, from standard input.
parse() {
  local parsed line
  mapfile -t parsed
  ((${#parsed[@]} == 7)) || return 1
  for line in "${parsed[@]}"; do [[ -n "$line" ]] || return 1; done
  node_dir="${parsed[0]}/bin"
  ffmpeg_dir="${parsed[1]}/bin"
  setpriv_dir="${parsed[2]}/bin"
  heif_dir="${parsed[3]}/bin"
  exiftool_dir="${parsed[4]}/bin"
  fonts_conf="${parsed[5]}"
  sandbox="${parsed[6]}"
  # What the unit must find on PATH, in this order. Tests make HEIC files with heif-enc.
  tools=("$node_dir/node" "$ffmpeg_dir/ffmpeg" "$ffmpeg_dir/ffprobe" "$setpriv_dir/setpriv"
    "$heif_dir/heif-dec" "$heif_dir/heif-info" "$heif_dir/heif-enc" "$exiftool_dir/exiftool")
}

# Says which of the tools and the fonts file is not in the store.
missing() {
  local tool
  for tool in "${tools[@]}"; do [[ -x "$tool" ]] || echo "no ${tool##*/} in ${tool%/*}"; done
  [[ -f "$fonts_conf" ]] || echo "no fonts file at $fonts_conf"
}

load_cached() {
  [[ -f "$cache_file" ]] || return 1
  parse <"$cache_file" || return 1
  [[ -z "$(missing)" ]] || return 1
  "$node_dir/node" -e '
    const s = JSON.parse(process.argv[1]);
    if (!s || !Array.isArray(s.SystemCallFilter) || s.SystemCallFilter.length === 0) process.exit(1);
  ' "$sandbox" 2>/dev/null || return 1
}

if ! load_cached; then
  metadata="$(eval_sandbox)"
  parse <<<"$metadata" || fail "could not parse Nix sandbox metadata"
  [[ -z "$(missing)" ]] || built_all
  [[ -z "$(missing)" ]] || fail "$(missing)"
  mkdir -p "$cache_dir"
  tmp_cache="$(mktemp "$cache_dir/.${cache_key}.XXXXXX")"
  printf '%s\n' "$metadata" >"$tmp_cache"
  mv -f "$tmp_cache" "$cache_file"
fi

properties=()
while IFS= read -r property; do
  properties+=(-p "$property")
done < <(
  "$node_dir/node" -e '
    const settings = JSON.parse(process.argv[1]);
    if (!Array.isArray(settings.SystemCallFilter) || settings.SystemCallFilter.length === 0) {
      console.error("check-sandbox: lar-server.service has no SystemCallFilter");
      process.exit(1);
    }
    for (const [name, value] of Object.entries(settings)) {
      if (typeof value === "boolean") console.log(name + "=" + (value ? "yes" : "no"));
      else if (name === "SystemCallFilter") for (const entry of value) console.log(name + "=" + entry);
      else console.log(name + "=" + (Array.isArray(value) ? value.join(" ") : value));
    }
    // The unit returns EPERM for a denied call; killing makes one the code shrugs off fail too.
    console.log("SystemCallErrorNumber=kill");
  ' "$sandbox"
)

# The service finds ffmpeg and ffprobe on PATH unless FFMPEG_PATH and FFPROBE_PATH say otherwise,
# and tests start it with their own settings, so the module's ffmpeg goes first on PATH too. It
# finds the photo tools on PATH only.
environment=(
  -E "PATH=$node_dir:$ffmpeg_dir:$setpriv_dir:$heif_dir:$exiftool_dir:$PATH"
  -E "HOME=$HOME"
  -E CI=1
  -E "FFMPEG_PATH=$ffmpeg_dir/ffmpeg"
  -E "FFPROBE_PATH=$ffmpeg_dir/ffprobe"
  -E "FONTCONFIG_FILE=$fonts_conf"
  -E LAR_FIXTURE_CACHE=0
)
for name in TMPDIR QSV_DEVICE VAAPI_DEVICE CUDA_DEVICE LAR_RTX_3090 LIBVA_DRIVER_NAME; do
  if [[ -n "${!name:-}" ]]; then environment+=(-E "$name=${!name}"); fi
done

sandboxed() {
  systemd-run --user --wait --pipe --quiet --same-dir "${environment[@]}" "${properties[@]}" "$@"
}

echo "check-sandbox: ${properties[*]}"
echo "check-sandbox: node $node_dir, ffmpeg $ffmpeg_dir, fonts $fonts_conf"

canary="$(mktemp -d)"
trap 'rm -rf "$canary"' EXIT
# Run all three sandbox canaries (seccomp SIGSYS on chown, module tools behind setpriv, and silent
# libass drawing with the unit's fonts) in one systemd transient unit.
"$node_dir/node" scripts/font-fallback.ts script >"$canary/fallback.ass"
cat >"$canary/canaries.sh" <<'EOF'
set -u
canary="$1"

node -e 'require("node:fs").chownSync(process.argv[1], process.getuid(), process.getgid())' "$0" 2>/dev/null
printf '%s\n' "$?" >"$canary/chown.status"

command -v node ffmpeg ffprobe setpriv heif-dec heif-info heif-enc exiftool >"$canary/tools.out"
launch() { setpriv --pdeathsig KILL -- /bin/sh -c '[ "$PPID" = "$1" ] || exit 1; shift; exec "$@"' sh "$$" "$@"; }
tools_rc=0
launch ffmpeg -hide_banner -version >/dev/null && launch ffprobe -hide_banner -version >/dev/null &&
  launch heif-dec --version >/dev/null && launch exiftool -ver >/dev/null || tools_rc=1
printf '%s\n' "$tools_rc" >"$canary/tools.rc"

script="$canary/fallback.ass"
draw() {
  env -i PATH="$PATH" FONTCONFIG_FILE="$FONTCONFIG_FILE" ffmpeg -hide_banner -nostdin -v "$1" \
    -f lavfi -i color=c=black:s=640x360:r=1:d=8 -vf "subtitles=filename=$script,format=gray" \
    -f rawvideo -y "$2" 2>&1
}
draw error /dev/null >"$canary/error.log" &
p_err=$!
draw info "$canary/frames.gray" >"$canary/draw.log" &
p_info=$!

err_rc=0
wait "$p_err" || err_rc=1
info_rc=0
wait "$p_info" || info_rc=1
printf '%s %s\n' "$err_rc" "$info_rc" >"$canary/libass.rc"
EOF
sandboxed "$(command -v bash)" "$canary/canaries.sh" "$canary"

status="$(<"$canary/chown.status")"
[[ "$status" == 159 ]] ||
  fail "a chown under the filter exited with $status, not SIGSYS (159), so the filter is not in force"

[[ "$(<"$canary/tools.rc")" == 0 ]] ||
  fail "ffmpeg, ffprobe, heif-dec, or exiftool does not run under the filter behind setpriv"
found="$(<"$canary/tools.out")"
[[ "$found" == "$(printf '%s\n' "${tools[@]}")" ]] ||
  fail "the unit finds ${found//$'\n'/ } on PATH, not the module's ${tools[*]}"

read -r err_rc info_rc <"$canary/libass.rc"
said="$(<"$canary/error.log")"
((err_rc == 0)) || fail "libass did not draw silently under the filter with the unit's fonts: $said"
[[ -z "$said" ]] || fail "libass did not draw silently under the filter with the unit's fonts: ffmpeg said this at -v error: $said"
((info_rc == 0)) || fail "libass did not draw at -v info under the filter with the unit's fonts: $(<"$canary/draw.log")"
judged="$("$node_dir/node" scripts/font-fallback.ts judge "$canary/frames.gray" "$canary/draw.log" 2>&1)" ||
  fail "libass drew with the wrong faces under the filter with the unit's fonts: $judged"

if [[ $# -eq 0 ]]; then
  set -- apps/media/src
fi
sandboxed "$node_dir/node" node_modules/vitest/vitest.mjs run "$@"
