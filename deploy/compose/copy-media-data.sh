#!/bin/sh
# Copies a Compose install's data from its volume in the `media` project, which 0.11 and earlier
# ran, into the volume the `lar` project uses for /data (docs/operations.md, "From 0.11 or
# earlier"). Run it in this folder once the old project is down and `docker compose pull` has
# fetched the new image, which does the copy. It changes nothing in the old volume.
#
# Safe to run again: a copy that stopped part way starts over, a new volume that already holds the
# same install (the same instance secret) is left as it is, and one that holds another install is
# refused.
#
#   ./copy-media-data.sh [volume]      # the old data volume, media_media-data by default
set -eu

from="${1:-media_media-data}"

die() {
  echo "copy-media-data: $*" >&2
  exit 1
}

docker volume inspect "$from" >/dev/null 2>&1 ||
  die "there is no volume $from; name the old data volume, which docker volume ls lists"
[ -z "$(docker ps -q --filter "volume=$from")" ] ||
  die "a running container uses $from; stop the old install first: docker compose -p media down --remove-orphans"

# The container Compose makes for this install, left stopped, holds the /data the install will use.
docker compose up --no-start --pull never lar
container="$(docker compose ps --all --quiet lar)"
[ -n "$container" ] || die "docker compose made no lar container"

docker run --rm --pull never --network none --entrypoint sh \
  --volumes-from "$container" --volume "$from:/from:ro" \
  --env FROM="$from" --env RUNNING="$(docker inspect -f '{{.State.Running}}' "$container")" \
  "$(docker inspect -f '{{.Image}}' "$container")" -c '
set -eu
secret=core/secrets/instance_secret
marker=/data/.copying-media-data
say() { echo "copy-media-data: $*" >&2; }

[ -s "/from/$secret" ] || { say "$FROM holds no Lar install: it has no $secret"; exit 1; }
if [ -e "$marker" ]; then
  [ "$RUNNING" = false ] || { say "a copy stopped part way, and Lar runs on it; run docker compose stop, then this again"; exit 1; }
  say "a copy stopped part way; starting over"
  find /data -mindepth 1 -delete
elif [ -n "$(ls -A /data)" ]; then
  if cmp -s "/from/$secret" "/data/$secret"; then
    say "the lar project already holds the install in $FROM; nothing to do"
    exit 0
  fi
  say "the lar project already holds another install, such as one a docker compose up started before this copy"
  say "if it holds nothing you want, run docker compose down, docker volume rm lar_lar-data, and this again"
  exit 1
fi
touch "$marker"
cp -a /from/. /data/
sync
rm "$marker"
say "copied $FROM into the lar project; start it with docker compose up -d"
'
