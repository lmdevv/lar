#!/usr/bin/env bash
# Runs an isolated Lar development stack for the current worktree: the core's self-hosted
# Convex backend (packages/platform) in Docker with its own volume and ports, plus the media
# service's credentials and a temporary output directory. The media service and both web clients
# use the core. The media service's sign-in boundary also runs alone in a container, so the stack
# suites and the web clients' development servers sign in through it (ADR 0007).
#
#   scripts/dev-stack.sh up             # start (or reuse) the backend, deploy, configure, write .env.local
#   scripts/dev-stack.sh env            # print this worktree's name, ports, and directories
#   scripts/dev-stack.sh down           # stop and remove the containers (the data volumes stay)
#   scripts/dev-stack.sh destroy        # remove the containers and their data volumes
#   scripts/dev-stack.sh prune [--dry-run]  # destroy the stacks whose worktrees are all deleted
#
# `up` creates the media service's service principal on the core and issues its key once, keeping
# it in the state directory while the core's volume lives.
#
# `up` writes TMDB=off and LAR_UPDATE_CHECK=false to the media service's .env.local so the stack
# suites stay offline.
#
# The stack name defaults to the worktree directory name; override with LAR_STACK. Ports derive
# from the name so worktrees do not collide; override the base with LAR_PORT_BASE.
#   base      media service
#   base + 1  movies web dev server (apps/web/movies at /movies/; every other path goes to base + 4)
#   base + 2  core Convex API
#   base + 3  core Convex HTTP actions
#   base + 4  account client dev server (apps/web/account)
#   base + 5  sign-in boundary (the media service's /api/auth/sign-in route alone)
#   base + 6  music web dev server (apps/web/music at /music/; every other path goes to base + 4)
set -euo pipefail

# Keep Convex CLI calls offline so they do not wait on Sentry or version.convex.dev.
convex_cli() {
  CI=1 CONVEX_VERSION_API_ORIGIN=http://127.0.0.1:9 pnpm exec convex "$@"
}

# Command substitution strips newlines at the end of a path, so the paths here end in a slash first.
root="$(cd "$(dirname "$0")/.." && printf '%s/' "$PWD")"
root="${root%/}"
image="${CONVEX_BACKEND_IMAGE:-$(<"${root}/deploy/convex-backend.image")}"
convex_memory="${LAR_CONVEX_MEMORY:-4g}"
boundary_memory="${LAR_BOUNDARY_MEMORY:-512m}"

raw_name="${LAR_STACK:-$(basename "$root")}"
name="$(printf '%s' "$raw_name" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-' | sed 's/-*$//')"

if [[ -n "${LAR_PORT_BASE:-}" ]]; then
  base="$LAR_PORT_BASE"
else
  slot=$(($(printf '%s' "$name" | cksum | cut -d' ' -f1) % 40))
  base=$((13200 + slot * 10))
fi

media_port=${base}
movies_port=$((base + 1))
core_port=$((base + 2))
core_site_port=$((base + 3))
account_port=$((base + 4))
boundary_port=$((base + 5))
music_port=$((base + 6))
core_container="media-platform-convex-${name}"
boundary_container="media-boundary-${name}"
state_base="${XDG_STATE_HOME:-$HOME/.local/state}/media-dev"
state_dir="${state_base}/${name}"
data_dir="${state_dir}/data"
transcode_dir="${TMPDIR:-/tmp}/media-dev-${name}/transcode"
backup_dir="${state_dir}/backups"
library_roots="${LAR_LIBRARY_ROOTS:-${state_dir}/library}"

print_env() {
  cat <<EOF
name=${name}
media_url=http://127.0.0.1:${media_port}
movies_url=http://localhost:${movies_port}/movies/
music_url=http://localhost:${music_port}/music/
core_container=${core_container}
core_convex_url=http://127.0.0.1:${core_port}
core_convex_site_url=http://127.0.0.1:${core_site_port}
account_url=http://localhost:${account_port}
boundary_container=${boundary_container}
sign_in_url=http://127.0.0.1:${boundary_port}/api/auth/sign-in
data_dir=${data_dir}
transcode_dir=${transcode_dir}
backup_dir=${backup_dir}
library_roots=${library_roots}
EOF
}

# Removes a stack's containers, data volume, and directories. The directories go last, so a stack
# whose volume Docker cannot remove keeps its record of worktrees and a later run can remove it.
remove_stack() {
  local stack="${1:?the stack name is empty}"
  docker rm -f "media-platform-convex-${stack}" "media-boundary-${stack}" >/dev/null 2>&1 || true
  docker volume rm -f "media-platform-convex-${stack}-data" >/dev/null || return 1
  rm -rf "${state_base:?}/${stack}" "${TMPDIR:-/tmp}/media-dev-${stack}"
}

# Waits until no other `up` or `prune` of this user holds the lock, so `prune` never removes a stack
# that a worktree is claiming. File descriptor 9 holds the lock until it is closed.
lock_stacks() {
  mkdir -p "$state_base"
  exec 9>>"${state_base}/.lock"
  ! command -v flock >/dev/null || flock 9
}

# Whether the worktree a record links to is certainly gone: entering it fails because it does not
# exist. Any other error, such as a folder this user may not look into, proves nothing. One `cd`
# gives the answer and its reason together, which file tests such as `-e` do not. The recorded path
# has no symbolic links, so a link on it now stands for something that was moved, not deleted.
worktree_gone() {
  local path error
  path="$(readlink "$1" && printf '/')" || return 1
  path="${path%$'\n/'}"
  [[ "$path" == /* ]] || return 1
  error="$(LC_ALL=C && cd -P "$path" 2>&1)" && return 1
  [[ "$error" == *": No such file or directory" ]] || return 1
  while [[ -n "$path" ]]; do
    [[ ! -L "$path" ]] || return 1
    path="${path%/*}"
  done
}

# Whether every worktree that started the stack is gone. A stack name does not identify its
# worktree (LAR_STACK), so a stack without readable records is never abandoned.
stack_abandoned() {
  local record abandoned=1
  for record in "$1"/*; do
    [[ -L "$record" ]] && worktree_gone "$record" || return 1
    abandoned=0
  done
  return "$abandoned"
}

prune_stacks() {
  local dry_run="$1" records stack failed=0
  lock_stacks
  for records in "$state_base"/*/worktrees; do
    stack_abandoned "$records" || continue
    stack="${records%/worktrees}"
    stack="${stack##*/}"
    if [[ -n "$dry_run" ]]; then
      echo "would remove ${stack}"
    elif remove_stack "$stack"; then
      echo "removed ${stack}"
    else
      echo "could not remove ${stack}" >&2
      failed=1
    fi
  done
  return "$failed"
}

case "${1:-up}" in
  env)
    print_env
    exit 0
    ;;
  down)
    docker rm -f "$core_container" "$boundary_container" >/dev/null 2>&1 || true
    echo "stopped ${core_container} and ${boundary_container}"
    exit 0
    ;;
  destroy)
    remove_stack "$name"
    echo "destroyed ${core_container} and ${boundary_container}"
    exit 0
    ;;
  prune)
    case "$#:${2:-}" in
      1: | 2:--dry-run)
        prune_stacks "${2:-}"
        ;;
      *)
        echo "usage: $0 prune [--dry-run]" >&2
        exit 2
        ;;
    esac
    exit 0
    ;;
  up) ;;
  *)
    echo "usage: $0 [up|env|down|destroy|prune [--dry-run]]" >&2
    exit 2
    ;;
esac

lock_stacks
mkdir -p "$data_dir" "$transcode_dir" "$backup_dir" "${state_dir}/library" "${state_dir}/worktrees"
# Each worktree that starts the stack has a symbolic link in `worktrees`, named by its path's hash.
worktree="$(cd -P "$root" && printf '%s/' "$PWD")"
worktree="${worktree%/}"
# Git reads the repository of its folder, and `/` has none that could be broken.
worktree_hash="$(printf '%s' "$worktree" | git -C / hash-object --stdin)"
ln -sfn "$worktree" "${state_dir}/worktrees/${worktree_hash:?}"
exec 9>&-

# The self-hosted backend refuses a mutation once the deployment wrote more than this many bytes in
# the last second (Convex's MAX_BYTES_WRITTEN_PER_SECOND knob, 4 MiB by default; see
# self-hosted/advanced/knobs.md in get-convex/convex-backend). Stack suites seed tens of megabytes
# back to back, so a development stack lifts it; the image and the NixOS module keep the default.
write_limit=$((256 * 1024 * 1024))

# Pulls an image this host lacks, trying three times: a registry that drops one connection should
# not fail a whole run.
pull_image() {
  local attempt
  docker image inspect "$1" >/dev/null 2>&1 && return 0
  for attempt in 1 2 3; do
    docker pull --quiet "$1" >/dev/null && return 0
    echo "could not pull $1 (attempt ${attempt} of 3)" >&2
    ((attempt == 3)) || sleep $((attempt * 5))
  done
  return 1
}

start_backend() {
  local box="$1" api_port="$2" http_port="$3"
  # A backend published on other ports is recreated; its data volume stays.
  if docker inspect "$box" >/dev/null 2>&1 &&
    ! docker inspect -f '{{json .HostConfig.PortBindings}}' "$box" | grep -qF "\"${api_port}/tcp\""; then
    docker rm -f "$box" >/dev/null
  fi
  if ! docker inspect "$box" >/dev/null 2>&1; then
    local mem_args=()
    [[ -z "$convex_memory" || "$convex_memory" == 0 ]] || mem_args=(--memory "$convex_memory")
    pull_image "$image"
    # The backend fetches its own OIDC discovery document from CONVEX_SITE_ORIGIN to verify auth
    # tokens, so it listens inside the container on the same ports the host uses. MALLOC_ARENA_MAX
    # and ISOLATE_IDLE_TIMEOUT_SECONDS match the production image's idle-memory settings (ADR 0027).
    docker run -d --name "$box" \
      ${mem_args[@]+"${mem_args[@]}"} \
      -p "127.0.0.1:${api_port}:${api_port}" -p "127.0.0.1:${http_port}:${http_port}" \
      -v "${box}-data:/convex/data" \
      -e CONVEX_CLOUD_ORIGIN="http://127.0.0.1:${api_port}" \
      -e CONVEX_SITE_ORIGIN="http://127.0.0.1:${http_port}" \
      -e DISABLE_BEACON=1 \
      -e MALLOC_ARENA_MAX=2 \
      -e ISOLATE_IDLE_TIMEOUT_SECONDS=60 \
      -e MAX_BYTES_WRITTEN_PER_SECOND="${write_limit}" \
      --entrypoint bash "$image" -c \
      "sed -e 's/--port 3210/--port ${api_port}/' -e 's/--site-proxy-port 3211/--site-proxy-port ${http_port}/' run_backend.sh >/tmp/run_backend.sh && exec bash /tmp/run_backend.sh" \
      >/dev/null
  elif [[ "$(docker inspect -f '{{.State.Running}}' "$box")" != "true" ]]; then
    docker start "$box" >/dev/null
  fi
}

wait_backend() {
  local box="$1" api_port="$2"
  for _ in $(seq 1 300); do
    curl -fsS "http://127.0.0.1:${api_port}/version" >/dev/null 2>&1 && return 0
    sleep 0.2
  done
  echo "Convex did not answer at http://127.0.0.1:${api_port} within 60 s" >&2
  docker logs --tail 40 "$box" >&2 || true
  exit 1
}

boundary_build_pid=""
cleanup_boundary_build() {
  if [[ -n "$boundary_build_pid" ]]; then
    kill "$boundary_build_pid" 2>/dev/null || true
    wait "$boundary_build_pid" 2>/dev/null || true
    boundary_build_pid=""
  fi
}
trap cleanup_boundary_build EXIT

# Build the sign-in boundary in the background while the backend starts, deploys, and configures.
node "${root}/apps/media/scripts/build.ts" --boundary >/dev/null &
boundary_build_pid=$!

start_backend "$core_container" "$core_port" "$core_site_port"
wait_backend "$core_container" "$core_port"

core_volume="$(docker volume inspect -f '{{.CreatedAt}}' "${core_container}-data")"
admin_key_file="${state_dir}/core-admin-key"
admin_key_volume_file="${state_dir}/core-admin-key-volume"
if [[ -s "$admin_key_file" && "$(cat "$admin_key_volume_file" 2>/dev/null)" == "$core_volume" ]]; then
  core_admin_key="$(<"$admin_key_file")"
else
  core_admin_key="$(docker exec "$core_container" ./generate_admin_key.sh | tail -n 1)"
  tmp_admin_key="$(umask 077 && mktemp "${state_dir}/.core-admin-key.XXXXXX")"
  printf '%s\n' "$core_admin_key" >"$tmp_admin_key"
  mv -f "$tmp_admin_key" "$admin_key_file"
  printf '%s\n' "$core_volume" >"$admin_key_volume_file"
fi

sign_in_url="http://127.0.0.1:${boundary_port}/api/auth/sign-in"

cat >"${root}/packages/platform/.env.local" <<ENV
CONVEX_SELF_HOSTED_URL=http://127.0.0.1:${core_port}
CONVEX_SELF_HOSTED_ADMIN_KEY=${core_admin_key}
LAR_SIGN_IN_URL=${sign_in_url}
ENV

cat >"${root}/apps/web/account/.env.local" <<ENV
VITE_PLATFORM_URL=http://127.0.0.1:${core_port}
VITE_MEDIA_BASE_URL=http://127.0.0.1:${media_port}
VITE_SIGN_IN_URL=${sign_in_url}
ACCOUNT_PORT=${account_port}
ENV

cat >"${root}/apps/web/movies/.env.local" <<ENV
VITE_PLATFORM_URL=http://127.0.0.1:${core_port}
VITE_MEDIA_BASE_URL=http://127.0.0.1:${media_port}
VITE_SIGN_IN_URL=${sign_in_url}
MOVIES_PORT=${movies_port}
ACCOUNT_DEV_URL=http://localhost:${account_port}
ENV

cat >"${root}/apps/web/music/.env.local" <<ENV
VITE_PLATFORM_URL=http://127.0.0.1:${core_port}
VITE_MEDIA_BASE_URL=http://127.0.0.1:${media_port}
VITE_SIGN_IN_URL=${sign_in_url}
MUSIC_PORT=${music_port}
ACCOUNT_DEV_URL=http://localhost:${account_port}
ENV

cd "${root}/packages/platform"
convex_cli deploy --yes --skip-large-indexes-check >/dev/null
CI=1 CONVEX_VERSION_API_ORIGIN=http://127.0.0.1:9 node scripts/configure.ts

# The media service's service principal and key on the core. The key is shown once, so it is kept
# in the state directory, beside the creation time of the core's volume it belongs to; a new volume
# gets a new principal, and a lost key a new key, whose first use retires the old ones. The key
# goes from the CLI's output to the file, never to a command line.
service_id_file="${state_dir}/core-service-id"
service_key_file="${state_dir}/core-service-key"
service_volume_file="${state_dir}/core-service-volume"
if [[ "$(cat "$service_volume_file" 2>/dev/null)" != "$core_volume" ]]; then
  rm -f "$service_id_file" "$service_key_file"
fi
json_value() {
  node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const v = JSON.parse(s); process.stdout.write(process.argv[1] ? v[process.argv[1]] : v); })' "${1:-}"
}
create_service() {
  convex_cli run core/accounts/host:createService '{"name":"media server"}' | json_value \
    >"${service_id_file}.partial"
  mv "${service_id_file}.partial" "$service_id_file"
  printf '%s\n' "$core_volume" >"$service_volume_file"
}
issue_service_key() {
  convex_cli run core/auth/apiKeys:issueServiceKey "{\"serviceId\":\"$(<"$service_id_file")\"}" |
    json_value key >"${service_key_file}.partial"
}
if [[ ! -s "$service_key_file" ]]; then
  [[ -s "$service_id_file" ]] || create_service
  (
    umask 077
    if ! issue_service_key; then
      create_service
      issue_service_key
    fi
  )
  mv "${service_key_file}.partial" "$service_key_file"
fi
media_ticket_keys="$(convex_cli env get LAR_TICKET_KEYS)"

# The sign-in boundary, built from this checkout and run alone on the host's network, so it reaches
# the core on loopback. Its settings, the ticket keys among them, go through a file, never argv.
if [[ -n "$boundary_build_pid" ]]; then
  wait "$boundary_build_pid"
  boundary_build_pid=""
fi
boundary_env="${state_dir}/boundary.env"
(
  umask 077
  cat >"$boundary_env" <<ENV
CONVEX_URL=http://127.0.0.1:${core_port}
LAR_TICKET_KEYS=${media_ticket_keys}
HOST=127.0.0.1
PORT=${boundary_port}
ENV
)
# Amazon's public mirror of Docker's official images has the same digest. Docker Hub limits pulls by
# address, and CI runners share theirs.
node_image="public.ecr.aws/docker/library/$(sed -n 's/^ARG NODE_IMAGE=//p' "${root}/deploy/image/Dockerfile")"
pull_image "$node_image"
boundary_mem_args=()
[[ -z "$boundary_memory" || "$boundary_memory" == 0 ]] || boundary_mem_args=(--memory "$boundary_memory")
docker rm -f "$boundary_container" >/dev/null 2>&1 || true
docker run -d --name "$boundary_container" --network host \
  ${boundary_mem_args[@]+"${boundary_mem_args[@]}"} \
  -e MALLOC_ARENA_MAX=2 \
  --user "$(id -u):$(id -g)" --env-file "$boundary_env" \
  -v "${root}/apps/media/dist:/app:ro" "$node_image" node /app/sign-in-boundary.js >/dev/null
# A CORS preflight answers 204 once the route is up, and spends no sign-in try, as a POST would.
boundary_ready() {
  [[ "$(curl -s -o /dev/null -w '%{http_code}' -X OPTIONS -H 'Origin: http://localhost' \
    -H 'Access-Control-Request-Method: POST' "$sign_in_url")" == 204 ]]
}
for _ in $(seq 1 300); do
  boundary_ready && break
  sleep 0.1
done
if ! boundary_ready; then
  echo "The sign-in boundary did not answer at ${sign_in_url} within 30 s" >&2
  docker logs --tail 40 "$boundary_container" >&2 || true
  exit 1
fi


(
  umask 077
  cat >"${root}/apps/media/.env.local" <<ENV
CONVEX_URL=http://127.0.0.1:${core_port}
CONVEX_PUBLIC_URL=http://127.0.0.1:${core_port}
LAR_SERVICE_API_KEY=$(<"$service_key_file")
LAR_TICKET_KEYS=${media_ticket_keys}
CONVEX_SELF_HOSTED_ADMIN_KEY=${core_admin_key}
CONVEX_BACKEND_DIR=${root}/packages/platform
LAR_BASE_URL=http://127.0.0.1:${media_port}
PORT=${media_port}
DATA_DIR=${data_dir}
TRANSCODE_DIR=${transcode_dir}
BACKUP_DIR=${backup_dir}
LIBRARY_ROOTS=${library_roots}
TMDB=off
LAR_UPDATE_CHECK=false
ENV
)

print_env
