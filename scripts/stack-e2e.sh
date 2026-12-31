#!/usr/bin/env bash
#   scripts/stack-e2e.sh
#   IMAGE=ghcr.io/lmdevv/lar:main scripts/stack-e2e.sh   # skip the build
#   QSV=1 scripts/stack-e2e.sh   # with compose.qsv.yaml: Quick Sync on the host's Intel GPU
#
# Env: IMAGE, PROJECT (compose project, default lar-e2e), LAR_PORT (18080), KEEP=1 to leave
# the stack running afterwards.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
project="${PROJECT:-lar-e2e}"
port="${LAR_PORT:-18080}"
image="${IMAGE:-}"

release="$("$root/scripts/check-version.sh")"
if [[ -z "$image" ]]; then
  image="lar:${project}"
  docker build -f "$root/deploy/image/Dockerfile" --build-arg LAR_VERSION="$release" -t "$image" "$root"
fi

library="$(mktemp -d)"
# Secrets the checks look for, as `grep -f` pattern files: never as an argument (docs/security.md).
secrets="$(mktemp -d)"
node "$root/apps/media/scripts/generate-fixtures.ts" "$library" >/dev/null
# Ten minutes of video, so its transcode still runs when the crash check kills the media service.
mkdir -p "$library/movies/Long Fixture (2020)"
"${FFMPEG_PATH:-ffmpeg}" -hide_banner -nostdin -v error -y -f lavfi \
  -i testsrc2=size=320x180:rate=24:duration=600 -c:v libx264 -preset ultrafast -pix_fmt yuv420p \
  -g 48 "$library/movies/Long Fixture (2020)/Long Fixture (2020).mp4"
# Ten minutes with a styled ASS track, which the service burns in below: long enough that its
# transcode, paused once it is ahead, is still there to read.
mkdir -p "$library/movies/Styled Fixture (2020)"
styled_script="$(mktemp --suffix=.ass)"
printf '%s\n' "[Script Info]" "ScriptType: v4.00+" "PlayResX: 320" "PlayResY: 180" "" "[V4+ Styles]" \
  "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding" \
  "Style: Default,DejaVu Sans,24,&H0000FFFF,&H000000FF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,1,1,2,10,10,10,1" \
  "" "[Events]" "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text" \
  "Dialogue: 0,0:00:00.00,0:10:00.00,Default,,0,0,0,,A styled line" >"$styled_script"
"${FFMPEG_PATH:-ffmpeg}" -hide_banner -nostdin -v error -y -f lavfi \
  -i testsrc2=size=320x180:rate=24:duration=600 -i "$styled_script" -map 0:v -map 1:s \
  -c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 48 -c:s copy \
  "$library/movies/Styled Fixture (2020)/Styled Fixture (2020).mkv"
rm -f "$styled_script"
# mktemp makes the folder private to this user; the lar user (PUID) must read it, as it must
# read any real library.
chmod -R a+rX "$library"

export LAR_IMAGE="$image"
export LAR_LIBRARY="$library"
export LAR_PORT="$port"
export LAR_BASE_URL="http://127.0.0.1:${port}"
# A second host for the same port, as Tailscale Funnel's name would be: the guest door (ADR 0007).
export LAR_GUEST_URL="http://localhost:${port}"
export TMDB=off
export LAR_UPDATE_CHECK=false
core_convex_url="${LAR_BASE_URL}/convex"
# The owner the packaged-stack suite sets the core up with, and the image's CLI signs in as.
owner_name=owner
owner_password=stack-test-password
export PUID="$(id -u)" PGID="$(id -g)"
compose_args=(-p "$project" -f "$root/deploy/compose/compose.yaml")
if [[ "${QSV:-0}" == 1 ]]; then
  compose_args+=(-f "$root/deploy/compose/compose.qsv.yaml")
fi
compose() { docker compose "${compose_args[@]}" "$@"; }

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    compose logs --no-color --tail 120 lar >&2 || true
  fi
  if [[ "${KEEP:-0}" != "1" ]]; then
    compose down --volumes --remove-orphans >/dev/null 2>&1 || true
    rm -rf "$library"
  fi
  rm -rf "$secrets" "${drawn:-}"
  exit $status
}
trap cleanup EXIT

compose down --volumes --remove-orphans >/dev/null 2>&1 || true
compose up -d --pull missing --no-build

# Whether its input holds a match. It reads all of the input, where `grep -q` stops at its first
# match: the writer then dies on a closed pipe, and `pipefail` fails a pipe that matched, which
# fails a check that should pass and passes a `!` check that should fail.
found() { grep "$@" >/dev/null; }
healthy() { curl -fsS "${LAR_BASE_URL}/api/health" 2>/dev/null | found '"backend":"connected"'; }
for _ in $(seq 1 120); do
  healthy && break
  sleep 2
done
healthy || { echo "the media service did not become healthy" >&2; exit 1; }

check() {
  if ! eval "$2"; then
    echo "check failed: $1" >&2
    exit 1
  fi
  echo "ok: $1"
}

in_media() { compose exec -T lar "$@"; }
media_pid() {
  in_media sh -c 'for p in /proc/[0-9]*; do
    case "$(tr "\0" " " < "$p/cmdline" 2>/dev/null)" in node\ --env-file=*) echo "${p#/proc/}";; esac
  done'
}
media_pid="$(media_pid)"
media_uid="$(in_media awk '/^Uid:/ { print $2 }' "/proc/${media_pid}/status")"
answers() { curl -fsS "${LAR_BASE_URL}$1" 2>/dev/null | found -F "$2"; }
owners() {
  in_media sh -c 'for p in /proc/[0-9]*; do
    tr "\0" " " <"$p/cmdline" 2>/dev/null | grep -q "^$0" && stat -c %U "$p"
  done' "$1" | sort -u
}

check "the image publishes one port" \
  '[[ "$(docker port "$(compose ps -q lar)" | wc -l)" -le 2 && -z "$(docker port "$(compose ps -q lar)" | grep -v "^8080/tcp ")" ]]'
status_of() { curl -s -o /dev/null -w "%{http_code}" "${LAR_BASE_URL}$1"; }
check "/convex is the core's Convex backend" '[[ "$(curl -fsS "${core_convex_url}/instance_name")" == core ]]'
convex_backends() {
  in_media sh -c 'for p in /proc/[0-9]*; do
    tr "\0" " " <"$p/cmdline" 2>/dev/null | grep -q "^/app/convex/convex-local-backend " && echo "${p#/proc/}"
  done' | wc -l
}
check "the image runs one Convex backend" '[[ "$(convex_backends)" -eq 1 ]]'
check "/api is the media service" 'answers /api/health "\"backend\":\"connected\""'
check "/ is the account client" 'answers / "<title>Lar</title>"'
check "/movies is the movies client" \
  '[[ "$(curl -s -o /dev/null -w "%{http_code} %{redirect_url}" "${LAR_BASE_URL}/movies")" == "308 ${LAR_BASE_URL}/movies/" ]] &&
    answers /movies/ "<title>Lar Movies</title>" && answers /movies/title/x "/movies/assets/"'
# The media service answers a photo's address with 401 for want of a pass.
photo_status() { curl -s --path-as-is -o /dev/null -w "%{http_code}" "${LAR_BASE_URL}$1/a/0/thumb/b"; }
photos_only_there() {
  local path
  [[ "$(photo_status /photos/image)" == 401 ]] || return 1
  for path in /{movies,music,convex}/photos/image /movies/photos/%69mage /movies//Photos/image \
    /photos/%69mage /PHOTOS/image //photos/image /movies/../photos/image; do
    [[ "$(photo_status "$path")" == 404 ]] || return 1
  done
}
check "a photo's file is served only where the address begins /photos/image/, spelled so" \
  photos_only_there
check "/music is the music client, and its art is the media service's" \
  '[[ "$(curl -s -o /dev/null -w "%{http_code} %{redirect_url}" "${LAR_BASE_URL}/music")" == "308 ${LAR_BASE_URL}/music/" ]] &&
    answers /music/ "<title>Lar Music</title>" && answers /music/albums/x "/music/assets/" &&
    [[ "$(status_of /music/art/0000)" != 200 ]] && ! curl -s "${LAR_BASE_URL}/music/art/0000" | found -F "<html"'
check "/photos is the photos client, on the household's address only" \
  '[[ "$(curl -s -o /dev/null -w "%{http_code} %{redirect_url}" "${LAR_BASE_URL}/photos")" == "308 ${LAR_BASE_URL}/photos/" ]] &&
    answers /photos/ "<title>Lar Photos</title>" && answers /photos/x "/photos/assets/" &&
    [[ "$(curl -s -o /dev/null -w "%{http_code}" "${LAR_GUEST_URL}/photos/")" == 404 ]]'
check "no web client names an address, so each reaches the core where it is served" \
  '! in_media grep -rqF "${core_convex_url}" /app/account /app/web /app/music /app/photos'
check "Convex HTTP actions stay inside the container" \
  '! curl -fsS "${LAR_BASE_URL}/convex/.well-known/jwks.json" 2>/dev/null | found -F "\"keys\"" &&
    in_media curl -fsS http://127.0.0.1:3211/.well-known/jwks.json | found -F "\"keys\""'
check "the data root has one folder per domain" '[[ "$(in_media ls /data | tr "\n" " ")" == "core server " ]]'
check "the Convex backend runs unprivileged" '[[ "$(owners /app/convex/convex-local-backend)" == convex ]]'
check "Caddy runs unprivileged" '[[ "$(owners "caddy run")" == caddy ]]'
check "no instance secret or service key is on a command line" \
  '! in_media sh -c "cat /proc/[0-9]*/cmdline 2>/dev/null | tr \"\\0\" \"\\n\" | grep -qxFf /data/core/secrets/instance_secret -f /data/core/secrets/media-service-key"'

check "the media service runs unprivileged" '[[ -n "$media_pid" && "$media_uid" == "$PUID" && "$media_uid" != 0 ]]'
check "the service environment is private" \
  '[[ "$(in_media stat -c "%u %a" /run/lar/media.env)" == "$PUID 600" ]]'
check "backups are the lar user's and private" \
  '[[ "$(in_media stat -c "%u %a" /data/core/backups)" == "$PUID 700" ]]'
check "the service state is the lar user's and private" \
  '[[ "$(in_media stat -c "%U %u %a" /data/server/media)" == "lar $PUID 700" ]]'
check "the media service's key is root's and private" \
  '[[ "$(in_media stat -c "%U %a" /data/core/secrets/media-service-key /data/core/secrets/media-service-id | sort -u)" == "root 600" ]]'
check "the media service signs in to the core with its stored key and the core's ticket keys" \
  '[[ "$(in_media sed -n s/^LAR_SERVICE_API_KEY=//p /run/lar/media.env)" == "$(in_media cat /data/core/secrets/media-service-key)" ]] &&
    in_media grep -qx "CONVEX_URL=http://127.0.0.1:3210" /run/lar/media.env &&
    in_media grep -qx "CONVEX_PUBLIC_URL=${core_convex_url}" /run/lar/media.env &&
    in_media grep -qx "CONVEX_BACKEND_DIR=/app/platform" /run/lar/media.env &&
    in_media grep -q "^LAR_TICKET_KEYS=." /run/lar/media.env &&
    ! in_media grep -q "^PLAYBACK_TOKEN_SECRET=" /run/lar/media.env'
# The service key and the ticket keys, by redirection only, one pattern per line in a private file.
secret_patterns() {
  (
    umask 077
    {
      in_media cat /data/core/secrets/media-service-key
      printf '\n'
      in_media sed -n 's/^LAR_TICKET_KEYS=//p' /run/lar/media.env
    } >"$secrets/patterns"
  )
  printf '%s\n' "$secrets/patterns"
}
check "the service key and ticket keys stay out of the log" \
  '! compose logs --no-color lar 2>&1 | found -F -f "$(secret_patterns)"'
check "the library is read-only" '! in_media setpriv --reuid=0 touch /media/library/written 2>/dev/null'
check "no secret is in the command line" \
  '! in_media cat "/proc/${media_pid}/cmdline" | tr "\0" "\n" | found "KEY\|SECRET"'
check "the admin key is not in the web app" \
  '! in_media sh -c "grep -rqF \"\$(sed -n s/^CONVEX_SELF_HOSTED_ADMIN_KEY=//p /run/lar/media.env)\" /app/account /app/web /app/music /app/photos"'
check "Convex refuses admin calls without the key" \
  '[[ "$(status_of /convex/api/check_admin_key)" =~ ^40[13]$ ]]'
guest_status() { curl -s -o /dev/null -w "%{http_code}" "$@"; }
check "the guest address serves a guest link's pages and refuses the rest of the install" \
  'curl -fsS "${LAR_GUEST_URL}/guest" | found -F "<title>Lar</title>" &&
    curl -fsS "${LAR_GUEST_URL}/movies/guest" | found -F "<title>Lar Movies</title>" &&
    curl -fsS "${LAR_GUEST_URL}/music/guest" | found -F "<title>Lar Music</title>" &&
    [[ "$(guest_status "${LAR_GUEST_URL}/")" == 302 && "$(guest_status "${LAR_GUEST_URL}/admin")" == 404 &&
      "$(guest_status "${LAR_GUEST_URL}/movies/")" == 404 && "$(guest_status "${LAR_GUEST_URL}/api/logs")" == 404 &&
      "$(guest_status "${LAR_GUEST_URL}/convex/api/check_admin_key")" == 404 ]]'
check "the guest address signs only guests in" \
  '[[ "$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "Content-Type: application/json" \
      -d "{\"provider\":\"password\",\"params\":{\"username\":\"${owner_name}\",\"password\":\"${owner_password}\"}}" \
      "${LAR_GUEST_URL}/api/auth/sign-in")" == 403 ]]'
check "a guest who leaves lands on the guest page" \
  '[[ "$(curl -s -o /dev/null -w "%{http_code} %{redirect_url}" "${LAR_GUEST_URL}/")" == "302 ${LAR_GUEST_URL}/guest" ]]'
# Before the root dot was stripped, `localhost.` reached the household's door and its /api/logs.
check "the guest host written with DNS's root dot reaches the guest door, never the household's" \
  '[[ "$(guest_status -H "Host: localhost.:${port}" "${LAR_BASE_URL}/api/logs")" == 404 &&
      "$(guest_status -H "Host: localhost.:${port}" "${LAR_BASE_URL}/admin")" == 404 ]] &&
    curl -fsS -H "Host: localhost.:${port}" "${LAR_BASE_URL}/guest" | found -F "<title>Lar</title>"'
check "a request through Tailscale Funnel reaches the guest door whatever host it names" \
  '[[ "$(guest_status -H "Tailscale-Funnel-Request: ?1" "${LAR_BASE_URL}/admin")" == 404 ]] &&
    curl -fsS -H "Tailscale-Funnel-Request: ?1" "${LAR_BASE_URL}/guest" | found -F "<title>Lar</title>"'
# MCP over HTTP for agents with an API key (ADR 0030): on the household's address, and on the guest
# address only once an admin lets agents in from the internet, which no install starts with.
mcp_status() { curl -s -o /dev/null -w "%{http_code}" -X POST -H "content-type: application/json" -d "{}" "$@"; }
# The status, body size, and content type of a POST, which a shut path answers as `404 0 `.
answer_of() { curl -s --path-as-is -o /dev/null -w "%{http_code} %{size_download} %{content_type}" -X POST -d "{}" "$@"; }
household_challenge="401 Bearer resource_metadata=\"${LAR_BASE_URL}/.well-known/oauth-protected-resource/mcp\""
check "/mcp advertises OAuth on the household's address, and is shut on the guest address and through Funnel" \
  '[[ "$(curl -s -o /dev/null -w "%{http_code} %header{www-authenticate}" -X POST -H "content-type: application/json" -d "{}" "${LAR_BASE_URL}/mcp")" == "$household_challenge" &&
    "$(answer_of "${LAR_GUEST_URL}/mcp")" == "404 0 " &&
    "$(answer_of -H "Tailscale-Funnel-Request: ?1" "${LAR_BASE_URL}/mcp")" == "404 0 " ]]'
check "Executor can discover OAuth and register with a chunked POST on the household address" \
  'curl -fsS "${LAR_BASE_URL}/.well-known/oauth-protected-resource/mcp" | found -F "${LAR_BASE_URL}/mcp" &&
    curl -fsS "${LAR_BASE_URL}/.well-known/oauth-authorization-server" | found -F "${LAR_BASE_URL}/api/oauth/register" &&
    curl -fsS -H "Content-Type: application/json" -H "Transfer-Encoding: chunked" \
      -d "{\"client_name\":\"Executor Local\",\"redirect_uris\":[\"http://127.0.0.1:18473/api/oauth/callback\"],\"token_endpoint_auth_method\":\"none\",\"application_type\":\"native\"}" \
      "${LAR_BASE_URL}/api/oauth/register" | found -F "client_id"'
# A whole answer as sent, status line, headers but the date, and body, to compare byte for byte.
raw_of() { curl -s -i --path-as-is -H "Expect:" "$@" | grep -av "^[Dd]ate: "; }
unserved="$(raw_of -X POST -d "{}" "${LAR_GUEST_URL}/no-such-path")"
check "a shut /mcp on the guest address answers a preflight, a chunked body, and an oversized one as an unserved path" \
  '[[ "$(raw_of -X POST -d "{}" "${LAR_GUEST_URL}/mcp")" == "$unserved" &&
    "$(raw_of -X OPTIONS -H "Origin: http://evil.test" -H "Access-Control-Request-Method: POST" \
      -H "Access-Control-Request-Headers: authorization" "${LAR_GUEST_URL}/mcp")" == "$unserved" &&
    "$(raw_of -X POST -H "Transfer-Encoding: chunked" -H "content-type: application/json" -d "{}" \
      "${LAR_GUEST_URL}/mcp")" == "$unserved" &&
    "$(raw_of -X POST -H "content-type: application/json" --data-binary @<(head -c 204800 /dev/zero) \
      "${LAR_GUEST_URL}/mcp")" == "$unserved" &&
    "$(raw_of -X GET "${LAR_GUEST_URL}/mcp")" == "$unserved" ]]'
# The guest door serves /mcp at one spelling, as the request line writes it. Every other answers as
# an unserved path, setting on or off, whatever key-shaped bearer it carries (ADR 0030).
other_spellings=(/%6Dcp /m%63p /%2Fmcp /mcp%2F /mcp%3Fx /%256Dcp /MCP /mcp/ //mcp "/mcp;x")
spelling_key="mk_$(printf 'spelt%.0s' 1 2).$(printf 'path%.0s' {1..8})"
spellings_unserved() {
  local spelling
  for spelling in "${other_spellings[@]}"; do
    [[ "$(raw_of -X POST -H "content-type: application/json" -H "Authorization: Bearer $spelling_key" \
      -d "{}" "${LAR_GUEST_URL}${spelling}")" == "$unserved" ]] || return 1
  done
}
check "a shut /mcp on the guest address answers every other spelling of the path as an unserved path" \
  spellings_unserved
# The household's address has no switch to pass: /mcp answers there at the spellings Caddy and the
# media service both read as /mcp, with the same key check.
check "the household's address serves /mcp written with percent-encoded letters, with the same key check" \
  '[[ "$(curl -s --path-as-is -o /dev/null -w "%{http_code} %header{www-authenticate}" -X POST -d "{}" "${LAR_BASE_URL}/%6Dcp")" == "$household_challenge" &&
    "$(curl -s --path-as-is -o /dev/null -w "%{http_code} %header{www-authenticate}" -X POST -d "{}" "${LAR_BASE_URL}/m%63p")" == "$household_challenge" ]]'
check "an app on the guest address is told to reach the core there" \
  'curl -fsS "${LAR_GUEST_URL}/api/client-config" | found -F "\"convexUrl\":\"${LAR_GUEST_URL}/convex\""'

in_media sh -c "kill $media_pid"
for _ in $(seq 1 60); do
  restarted="$(media_pid)"
  [[ -n "$restarted" && "$restarted" != "$media_pid" ]] && healthy && break
  sleep 1
done
check "s6 restarts the media service when it dies" '[[ -n "$restarted" && "$restarted" != "$media_pid" ]] && healthy'

# The status of each of `$2` requests for the URL `$1`, one a line, sent by one curl over one
# connection, so a slow host refills no bucket between them; curl arguments, such as a header,
# follow. A separate curl for each request took long enough under load to refill a limit.
burst() {
  local url="$1" count="$2"
  shift 2
  curl -s -w '\nSTATUS %{http_code}\n' "$@" "${url}?n=[1-${count}]" | sed -n 's/^STATUS //p'
}

statuses="$(burst "${LAR_BASE_URL}/api/health" 80)"
check "a client past its limit through Caddy gets 429" 'grep -qx 429 <<<"$statuses"'
check "the container's health check is never limited" \
  '[[ "$(in_media curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:4300/api/health)" == 200 ]] &&
    [[ "$(docker inspect -f "{{.State.Health.Status}}" "$(compose ps -q lar)")" == healthy ]]'
sleep 7
spoofed="$(burst "${LAR_BASE_URL}/api/health" 80 -H "X-Forwarded-For: 127.0.0.1")"
check "a client cannot pass as the install by sending X-Forwarded-For" 'grep -qx 429 <<<"$spoofed"'
sleep 7

LAR_PACKAGED_STACK=1 \
  LAR_PACKAGED_CONVEX_URL="$core_convex_url" \
  LAR_PACKAGED_SERVER_URL="$LAR_BASE_URL" \
  LAR_PACKAGED_LIBRARY=/media/library \
  LAR_PACKAGED_OWNER="$owner_name" \
  LAR_PACKAGED_PASSWORD="$owner_password" \
  LAR_PACKAGED_RESTART="docker compose ${compose_args[*]} restart lar" \
  LAR_PACKAGED_GUEST_URL="$LAR_GUEST_URL" \
  pnpm --dir "$root" exec vitest run --root "$root" apps/media/src/stack/packaged-stack.test.ts

# The first value at a path, such as `0.id`, of the JSON on stdin.
json_at() {
  node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const v = process.argv[1].split(".").reduce((o, k) => o?.[k], JSON.parse(s));
    if (v === undefined || v === null) process.exit(1);
    process.stdout.write(String(v)); })' "$1"
}
# Negotiates a stream for a ticket, as a player at most `$2` pixels tall; prints the stream URL.
negotiate() {
  node -e 'const [url, ticket, height] = process.argv.slice(1);
    const capabilities = { containers: ["mp4"], videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
      audioCodecs: [{ codec: "aac" }], maxWidth: Math.round((Number(height) * 16) / 9),
      maxHeight: Number(height), hls: false, mse: true };
    fetch(`${url}/api/playback/negotiate`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ticket, capabilities, startSeconds: 0 }) })
      .then(async (r) => { const b = await r.json(); if (r.status !== 200) throw new Error(JSON.stringify(b)); process.stdout.write(b.url); })
      .catch((e) => { console.error(String(e)); process.exit(1); });' "$LAR_BASE_URL" "$1" "$2"
}
# A new stream ticket for the title the image's CLI finds by `$1`.
cli_ticket() {
  local title
  title="$(in_media lar movies titles search --query "$1" | json_at 0.id)" &&
    in_media lar movies play start --title-id "$title" | json_at ticket
}

# The sign-in boundary (ADR 0007). Sign-ins straight to the core are refused, and one client gets
# 10 sign-ins at once through the boundary. An unknown username keeps the owner's own limit whole.
straight_sign_in="$(curl -s -X POST -H "content-type: application/json" \
  -d "{\"path\":\"auth:signIn\",\"args\":{\"provider\":\"password\",\"params\":{\"username\":\"$owner_name\",\"password\":\"$owner_password\"}},\"format\":\"json\"}" \
  "${core_convex_url}/api/action")"
check "a sign-in sent straight to auth:signIn over /convex is refused" \
  'grep -qF "\"code\":\"forbidden\"" <<<"$straight_sign_in" && ! grep -qF "refreshToken" <<<"$straight_sign_in"'
# The packaged suite above signed in from this host, so wait until the host's budget is whole:
# 10 tries, one every 5 seconds.
sleep 50
sign_ins="$(burst "${LAR_BASE_URL}/api/auth/sign-in" 11 -X POST -H "content-type: application/json" \
  -d '{"provider":"password","params":{"username":"nobody-e2e","password":"wrong-password"}}')"
check "the eleventh fast sign-in from one client gets a rate limit" \
  '[[ "$(head -n 10 <<<"$sign_ins" | sort -u)" == 401 && "$(tail -n 1 <<<"$sign_ins")" == 429 ]]'
check "the boundary logs its sign-ins without a password" \
  'compose logs --no-color lar 2>&1 | grep -F "SignInBoundary.relayed" >/dev/null &&
    ! compose logs --no-color lar 2>&1 | found -F -e "$owner_password" -e wrong-password'

# A published `main` image is labelled `main` instead, so the label is checked only when this
# script built the image (and in the Image workflow, which builds it with the version).
if [[ -z "${IMAGE:-}" ]]; then
  label="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$image")"
  check "the image's version label is the release version" '[[ "$label" == "$release" ]]'
fi
check "the image's CLI reports the release version" '[[ "$(in_media lar --version)" == "$release" ]]'
check "the image's CLI signs in to the core" \
  'printf %s "$owner_password" | in_media lar auth login --username "$owner_name" >/dev/null'
check "the image's CLI calls the core as the owner" \
  '[[ "$(in_media lar auth sessions current | json_at username)" == "$owner_name" ]]'

# Agents from the internet, which the owner lets in: /mcp opens on the guest address at that one
# path, and every client through Funnel spends one sign-in budget while Funnel's loopback address
# is untrusted, whatever X-Forwarded-For each sends. Funnel sets that header to its client itself.
guess_key="mk_$(printf 'made%.0s' 1 2).$(printf 'up%.0s' {1..12})"
in_media lar admin agents configure --internet >/dev/null
for _ in $(seq 1 60); do
  [[ "$(mcp_status "${LAR_GUEST_URL}/mcp")" == 401 ]] && break
  sleep 1
done
check "an admin opens /mcp on the guest address at that path alone" \
  '[[ "$(curl -s -o /dev/null -w "%{http_code} %header{www-authenticate}" -X POST -d "{}" "${LAR_GUEST_URL}/mcp")" == "401 Bearer" &&
    "$(answer_of "${LAR_GUEST_URL}/mcp/")" == "404 0 " && "$(answer_of "${LAR_GUEST_URL}//mcp")" == "404 0 " &&
    "$(answer_of "${LAR_GUEST_URL}/MCP")" == "404 0 " && "$(answer_of "${LAR_GUEST_URL}/movies/mcp")" == "404 0 " &&
    "$(answer_of "${LAR_GUEST_URL}/api/mcp")" == "404 0 " && "$(answer_of "${LAR_GUEST_URL}/x/../mcp")" == "404 0 " &&
    "$(guest_status "${LAR_GUEST_URL}/admin")" == 404 && "$(guest_status "${LAR_GUEST_URL}/api/logs")" == 404 ]]'
check "an open /mcp on the guest address takes POST and DELETE alone, and answers any other method as an unserved path" \
  '[[ "$(raw_of "${LAR_GUEST_URL}/mcp")" == "$unserved" &&
    "$(raw_of -X OPTIONS -H "Origin: http://evil.test" -H "Access-Control-Request-Method: POST" \
      -H "Access-Control-Request-Headers: authorization" "${LAR_GUEST_URL}/mcp")" == "$unserved" &&
    "$(raw_of -X PUT -d "{}" "${LAR_GUEST_URL}/mcp")" == "$unserved" &&
    "$(curl -s -o /dev/null -w "%{http_code} %header{www-authenticate}" -X DELETE "${LAR_GUEST_URL}/mcp")" == "401 Bearer" ]]'
check "an open /mcp on the guest address answers every other spelling of the path as an unserved path" \
  spellings_unserved
# Guesses at /mcp through Funnel from the container's loopback, one curl over one connection: each
# of `$@` is a client address Funnel names in X-Forwarded-For, one guess each, `$count` for the first.
funnel_guesses() {
  local count="$1" args=() address i
  shift
  for address in "$@"; do
    for i in $(seq 1 "$count"); do
      args+=(-s -o /dev/null -w '%{http_code}\n' -X POST -H "Tailscale-Funnel-Request: ?1"
        -H "X-Forwarded-For: ${address}" -H "authorization: Bearer ${guess_key}" -d "{}"
        http://127.0.0.1:8080/mcp --next)
    done
    count=1
  done
  in_media curl "${args[@]:0:${#args[@]}-1}"
}
funnel="$(funnel_guesses 1 203.0.113.11 203.0.113.12 203.0.113.13 203.0.113.14 203.0.113.15 \
  203.0.113.16 203.0.113.17 203.0.113.18 203.0.113.19 203.0.113.20 203.0.113.21 203.0.113.22)"
check "Funnel's clients through an untrusted loopback spend one sign-in budget" \
  'grep -qx 401 <<<"$funnel" && [[ "$(tail -n 1 <<<"$funnel")" == 429 ]]'
ticket="$(cli_ticket "Big Buck Fixture")" ||
  { echo "check failed: the image's CLI starts a play on the core" >&2; exit 1; }
play_url="$(negotiate "$ticket" 1080)" ||
  { echo "check failed: the media service admits the CLI's ticket" >&2; exit 1; }
echo "ok: the image's CLI starts a play the media service admits: ${play_url%%\?*}"
check "the stream URL is at the public URL" '[[ "$play_url" == "$LAR_BASE_URL/"* ]]'
check "the stream URL plays from the host" \
  '[[ "$(curl -fsS -r 0-0 -o /dev/null -w "%{http_code}" "$play_url")" =~ ^20[06]$ ]]'
check "the CLI login is root's and private, in the data volume" \
  '[[ -n "$(in_media find /data/server/config/lar/sessions -type f)" &&
    -z "$(in_media find /data/server/config/lar/sessions -type f \( ! -user root -o ! -perm 600 \))" ]]'
check "the retained log records the streams" \
  'in_media grep -rqF "\"message\":\"Stream.started\"" /data/server/media/logs'
check "the retained log is private to the lar user" \
  '[[ "$(in_media stat -c "%u %a" /data/server/media/logs)" == "$PUID 700" ]] &&
    ! in_media find /data/server/media/logs -type f ! -perm 600 | found .'

running_ffmpeg() {
  in_media sh -c 'for p in /proc/[0-9]*; do
    [ "$(cat "$p/comm" 2>/dev/null)" = ffmpeg ] && [ "$(cut -d" " -f3 "$p/stat" 2>/dev/null)" != Z ] &&
      echo "${p#/proc/}"
  done' || true
}
long_ticket="$(cli_ticket "Long Fixture")" && long_url="$(negotiate "$long_ticket" 144)" &&
  curl -fsS -o /dev/null "$long_url" ||
  { echo "check failed: the media service transcodes the long fixture" >&2; exit 1; }
check "the media service runs ffmpeg before it crashes" '[[ -n "$(running_ffmpeg)" ]]'
crashed="$(media_pid)"
in_media sh -c "kill -KILL $crashed"
# Caddy logs a request it cannot pass on, and an admin may not learn of a photo from that (ADR 0032).
# The second names the whole URL in its request line, as a client of a proxy does.
photo_file="/photos/image/e2ephoto/0/original/k1.e2eseal?ticket=e2epass"
curl -s -o /dev/null "${LAR_BASE_URL}${photo_file}" || true
curl -s -o /dev/null --request-target "${LAR_BASE_URL}${photo_file}" "$LAR_BASE_URL" || true
curl -s -o /dev/null "${LAR_BASE_URL}/movies${photo_file}" || true
curl -s -o /dev/null -X PATCH -d e2ebytes "$LAR_BASE_URL/api/photos/uploads/e2eupload" || true
# An iPhone resumes by itself only after a connection that closed without an answer.
resuming="$(curl -s -o /dev/null -w "%{http_code}" -I -H "Upload-Draft-Interop-Version: 6" \
  "$LAR_BASE_URL/api/photos/uploads/e2eupload" || true)"
# Anyone may send this one, so it may not fill the log with what it carries.
refused="$(curl -s -o /dev/null -w "%{http_code}" -X POST -H "X-E2e: e2eheader" \
  "${LAR_GUEST_URL}/guest" || true)"
sleep 1
check "a media service killed with SIGKILL leaves no ffmpeg running a second later" \
  '[[ -z "$(running_ffmpeg)" ]]'
check "Caddy closes a resuming upload it cannot pass on without an answer" '[[ "$resuming" == 000 ]]'
check "Caddy refuses a wrong method at the guest address without logging it" \
  '[[ "$refused" == 405 ]] && ! compose logs --no-color lar 2>&1 | found -F e2eheader'
check "Caddy logs a photo's file without saying which" \
  '[[ "$(compose logs --no-color lar 2>&1 | grep -cF "/photos/image/REDACTED")" == 2 ]] &&
    ! compose logs --no-color lar 2>&1 | found -F -e e2ephoto -e e2eseal -e e2epass'
check "Caddy logs an upload without saying which" \
  'compose logs --no-color lar 2>&1 | found -F "/api/photos/uploads/REDACTED" &&
    ! compose logs --no-color lar 2>&1 | found -F e2eupload'
for _ in $(seq 1 60); do
  restarted="$(media_pid)"
  [[ -n "$restarted" && "$restarted" != "$crashed" ]] && healthy && break
  sleep 1
done
check "s6 restarts the media service after it crashes" \
  '[[ -n "$restarted" && "$restarted" != "$crashed" ]] && healthy'

archives() { in_media sh -c "ls /data/core/backups | grep -c '^core-manual-.*\.zip$'" || true; }
service_key="$(in_media cat /data/core/secrets/media-service-key)"
before="$(archives)"
in_media sh -c 'echo 0.0.0-previous > /data/core/version'
compose restart lar >/dev/null
for _ in $(seq 1 60); do
  healthy && break
  sleep 2
done
check "an upgrade of the core backs it up first" '[[ "$(archives)" -gt "$before" ]]'
check "the upgrade backup is the lar user's" \
  '[[ -z "$(in_media find /data/core/backups -name "core-manual-*.zip" ! -uid "$PUID")" ]]'
check "the restarted service keeps its secrets" 'healthy'
check "a restart reuses the media service's key" \
  '[[ "$(in_media cat /data/core/secrets/media-service-key)" == "$service_key" ]]'

check "a deployed upgrade clears its backup marker" '! in_media test -e /data/core/upgrade-backup'

after="$(archives)"
in_media sh -c 'cp /data/core/version /data/core/upgrade-backup && echo 0.0.0-previous > /data/core/version'
compose restart lar >/dev/null
for _ in $(seq 1 60); do
  healthy && break
  sleep 2
done
check "the service is healthy after the retried upgrade" 'healthy'
check "a retried upgrade does not back up again" '[[ "$(archives)" -eq "$after" ]]'

service_id="$(in_media cat /data/core/secrets/media-service-id)"
in_media rm /data/core/secrets/media-service-key
compose restart lar >/dev/null
for _ in $(seq 1 60); do
  healthy && break
  sleep 2
done
check "a lost service key is issued again to the same principal" \
  'healthy && [[ "$(in_media cat /data/core/secrets/media-service-id)" == "$service_id" &&
    "$(in_media cat /data/core/secrets/media-service-key)" != "$service_key" ]]'

# An outer proxy on the container's loopback, as a TLS proxy beside the NixOS module connects:
# 80 requests for one client, then one for another, all from one curl over one connection, so no
# refill falls between them. A curl for each request let a slow host refill the bucket past the
# burst, and the last request land after a refill, which made the untrusted check flake.
through_outer_proxy() {
  in_media curl -s -w '\nSTATUS %{http_code}\n' -H "X-Forwarded-For: 203.0.113.1" \
    'http://127.0.0.1:8080/api/health?n=[1-80]' --next \
    -s -w '\nSTATUS %{http_code}\n' -H "X-Forwarded-For: 203.0.113.2" \
    http://127.0.0.1:8080/api/health | sed -n 's/^STATUS //p'
}
outer="$(through_outer_proxy)"
check "an untrusted outer proxy's clients count as one client" \
  'grep -qx 429 <<<"$outer" && [[ "$(tail -n 1 <<<"$outer")" == 429 ]]'
sleep 7
export LAR_TRUSTED_PROXIES=127.0.0.1/32
compose up -d --no-build >/dev/null 2>&1
for _ in $(seq 1 60); do
  healthy && break
  sleep 2
done
outer="$(through_outer_proxy)"
check "a trusted outer proxy's clients each get their own limit" \
  'grep -qx 429 <<<"$outer" && [[ "$(tail -n 1 <<<"$outer")" == 200 ]]'
for _ in $(seq 1 60); do
  [[ "$(mcp_status "${LAR_GUEST_URL}/mcp")" == 401 ]] && break
  sleep 1
done
funnel="$(funnel_guesses 11 203.0.113.50 203.0.113.51)"
check "Funnel's clients through a trusted loopback each get their own sign-in budget" \
  '[[ "$(sed -n 11p <<<"$funnel")" == 429 && "$(tail -n 1 <<<"$funnel")" == 401 ]]'
funnel="$(funnel_guesses 1 2001:db8:1:2::1 2001:db8:1:2::2 2001:db8:1:2::3 2001:db8:1:2::4 \
  2001:db8:1:2::5 2001:db8:1:2::6 2001:db8:1:2::7 2001:db8:1:2::8 2001:db8:1:2::9 2001:db8:1:2::a \
  2001:db8:1:2::b 2001:db8:1:3::1)"
check "Funnel's IPv6 clients spend one sign-in budget for each /64" \
  '[[ "$(sed -n 11p <<<"$funnel")" == 429 && "$(tail -n 1 <<<"$funnel")" == 401 ]]'

# A styled text track burned in through the service, as a player asks for one: its first segment
# comes, and no font cache is written anywhere while it runs.
burning() {
  node -e 'const [url, ticket] = process.argv.slice(1);
    const capabilities = { containers: ["mp4"], videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
      audioCodecs: [{ codec: "aac" }], maxWidth: 640, maxHeight: 360, hls: false, mse: true };
    (async () => {
      const r = await fetch(`${url}/api/playback/negotiate`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: ticket, capabilities, startSeconds: 0, burnInSubtitle: "e1" }) });
      const answer = await r.json();
      if (r.status !== 200) throw new Error(JSON.stringify(answer));
      const segment = await fetch(new URL(`0.m4s${new URL(answer.url).search}`, answer.url));
      process.stdout.write(`${answer.burnedInSubtitle} ${segment.status} ${(await segment.arrayBuffer()).byteLength}`);
    })().catch((e) => { console.error(String(e)); process.exit(1); });' "$LAR_BASE_URL" "$1"
}
in_media touch /tmp/before-burn
burned="$(burning "$(cli_ticket "Styled Fixture")")" || burned="failed"
check "the media service burns a styled text track in" '[[ "$burned" =~ ^e1\ 200\ [1-9] ]]'

# The service keeps its tools' standard error unless a run fails, so libass draws again with what
# the burn-in's own ffmpeg runs with, read from it: its binary, user, groups, and environment. At
# the service's `-v error` it draws silently, so fontconfig, whose cache the image built, had
# nothing to say or write; and a style naming a family the image lacks draws in DejaVu Sans's
# faces at their size, as the frames and libass's choices at `-v info` show
# (scripts/font-fallback.ts).
burner_pid() {
  in_media sh -c 'for p in /proc/[0-9]*; do
    [ "$(awk "/^PPid:/ { print \$2 }" "$p/status" 2>/dev/null)" = "$1" ] || continue
    case "$(tr "\0" " " < "$p/cmdline" 2>/dev/null)" in *subtitles=*) echo "${p#/proc/}";; esac
  done' sh "$(media_pid)"
}
drawn="$(mktemp -d)"
libass_says() {
  local pid exe identity environment
  pid="$(burner_pid)"
  [[ "$pid" =~ ^[0-9]+$ ]] || { echo "no burn-in ffmpeg under the media service"; return; }
  mapfile -t identity < <(in_media awk '/^Uid:/ { u = $2 } /^Gid:/ { g = $2 }
    /^Groups:/ { $1 = ""; gsub(/^ +| +$/, ""); gsub(/ +/, ","); s = $0 }
    END { print "--reuid=" u; print "--regid=" g; print "--groups=" (s == "" ? g : s) }' "/proc/${pid}/status")
  # A process's binary and environment are readable only to its own user: the container's root
  # lacks the capability to read another's.
  exe="$(in_media setpriv "${identity[@]}" readlink "/proc/${pid}/exe")"
  mapfile -d '' -t environment < <(in_media setpriv "${identity[@]}" cat "/proc/${pid}/environ")
  [[ -n "$exe" && ${#environment[@]} -gt 0 ]] || { echo "the burn-in ffmpeg could not be read"; return; }
  node "$root/scripts/font-fallback.ts" script |
    in_media sh -c 'cat >/tmp/fallback.ass && chmod a+r /tmp/fallback.ass && rm -f /tmp/frames.gray'
  draw() {
    in_media setpriv "${identity[@]}" --inh-caps=-all env -i "${environment[@]}" "$exe" \
      -hide_banner -nostdin -v "$1" -f lavfi -i color=c=black:s=640x360:r=1:d=8 \
      -vf subtitles=filename=/tmp/fallback.ass,format=gray -f rawvideo -y "$2" 2>&1
  }
  draw error /dev/null
  draw info /tmp/frames.gray >"$drawn/draw.log"
  in_media cat /tmp/frames.gray >"$drawn/frames.gray"
}
libass_said="$(libass_says)" || true
[[ -z "$libass_said" ]] || printf 'libass said:\n%s\n' "$libass_said" >&2
check "libass draws as the burn-in's ffmpeg runs, and fontconfig says nothing" \
  '[[ -z "$libass_said" ]]'
check "a style naming a family the image lacks draws in DejaVu Sans's faces at their size" \
  'node "$root/scripts/font-fallback.ts" judge "$drawn/frames.gray" "$drawn/draw.log"'
check "the burn-in wrote no font cache" \
  '[[ -z "$(in_media find / -xdev -newer /tmp/before-burn -path "*fontconfig*" 2>/dev/null)" ]]'

if [[ "${QSV:-0}" == 1 ]]; then
  check "the lar user encodes with Quick Sync in the container" \
    'in_media setpriv --reuid=lar --regid=lar --init-groups ffmpeg -hide_banner -nostdin \
      -v error -init_hw_device qsv=hw,child_device=/dev/dri/renderD128 -filter_hw_device hw -f lavfi \
      -i testsrc2=size=320x240:rate=10:duration=1 -vf hwupload=extra_hw_frames=16,format=qsv \
      -c:v h264_qsv -f null -'
  check "no transcode fell back from Quick Sync" \
    '! compose logs lar | found "TranscodeCapabilities.quarantined\|encoder_failed"'
fi
