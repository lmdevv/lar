#!/usr/bin/env bash
# Builds the HDR demo library image, tagged with the name in deploy/hdr-demo-library/image, from
# `scripts/demo-library.sh --set hdr`, after checking that the folder holds Sol Levante's two
# versions, each read back as HDR10, with its NFO, artwork, and CREDITS.md. A published version is
# never overwritten: change what goes in, then bump the version there.
#
#   scripts/build-hdr-demo-library.sh [--from DIR]           # build it into the local Docker
#   scripts/build-hdr-demo-library.sh --excerpt SECONDS      # the same from the master's start
#   scripts/build-hdr-demo-library.sh [--from DIR] --push    # build linux/amd64 and linux/arm64 and push it
#
# --from builds from a finished `scripts/demo-library.sh --set hdr --dir DIR` as it is, without
# downloading or changing anything in DIR. Without it, the script downloads the 37 GB master into a
# temporary folder under TMPDIR, encodes both versions, and removes the folder afterwards.
# --excerpt encodes only the master's first SECONDS, read over HTTP, which checks the encode and
# the image in minutes. --push refuses a version that lacks any of the film's pictures. Needs
# Docker, and for an encode curl, unzip, and ffmpeg with zimg, libx265, and SVT-AV1 (`nix develop`
# has them all).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
image="$(<"$root/deploy/hdr-demo-library/image")"
tag="${image%@*}"
dockerfile="$root/deploy/hdr-demo-library/Dockerfile"
master="SolLevante_HDR10_r2020_ST2084_UHD_24fps_1000nit.mov"
master_url="https://s3.amazonaws.com/download.opencontent.netflix.com/SolLevante/hdr10/$master"
# The master runs 263.08 s at 24 pictures a second.
film_pictures=6314
from="" excerpt="" push=0
while (($#)); do
  case "$1" in
    --from) from="${2:?--from needs a folder}"; shift 2 ;;
    --excerpt) excerpt="${2:?--excerpt needs a number of seconds}"; shift 2 ;;
    --push) push=1; shift ;;
    *) echo "usage: $0 [--from DIR | --excerpt SECONDS] [--push]" >&2; exit 2 ;;
  esac
done
[[ -z "$from" || -z "$excerpt" ]] || { echo "--from and --excerpt don't go together" >&2; exit 2; }
((push == 0)) || [[ -z "$excerpt" ]] || { echo "an excerpt is never published" >&2; exit 2; }

# Push only when the registry says the tag doesn't exist. Any other failure, such as the registry
# being unreachable, stops here rather than risk replacing a published version.
if ((push)); then
  if found="$(docker buildx imagetools inspect "$tag" 2>&1)"; then
    echo "$tag is already published; bump the version in deploy/hdr-demo-library/image to change it"
    exit 0
  fi
  [[ "$found" == *": not found"* ]] || { echo "could not check $tag: $found" >&2; exit 1; }
fi

if [[ -n "$from" ]]; then
  library="$(cd "$from" && pwd)"
else
  library="$(mktemp -d)"
  trap 'rm -rf "$library"' EXIT
  if [[ -n "$excerpt" ]]; then
    # demo-library.sh takes a file already in its cache as the master.
    mkdir -p "$library/.cache"
    ffmpeg -nostdin -v error -t "$excerpt" -i "$master_url" -map 0 -c copy "$library/.cache/$master"
  fi
  "$root/scripts/demo-library.sh" --dir "$library" --set hdr >&2
  rm -rf "$library/.cache"
  # The media service reads the files as an unprivileged user.
  chmod -R a+rX "$library"
fi

title="Movies/Sol Levante (2020)"
hevc="$title/Sol Levante (2020) {edition-4K HDR10}.mkv"
av1="$title/Sol Levante (2020) {edition-1080p HDR10 AV1}.mp4"
problems=()

# The Dockerfile copies each file by name, so the folder must hold exactly these: a file it doesn't
# name would be left out silently.
expected="$(printf '%s\n' CREDITS.md "$title/movie.nfo" "$title/poster.jpg" "$title/fanart.jpg" "$hevc" "$av1" | sort)"
found="$(cd "$library" && find . -path ./.cache -prune -o -type f -print | sed 's|^\./||' | sort)"
while IFS= read -r file; do
  [[ -n "$file" ]] && problems+=("missing $file")
done < <(comm -23 <(echo "$expected") <(echo "$found"))
while IFS= read -r file; do
  [[ -n "$file" ]] && problems+=("$file is not in the Dockerfile")
done < <(comm -13 <(echo "$expected") <(echo "$found"))

streams() {
  ffprobe -v error -select_streams "$2" -of compact=p=0 -show_entries "$3" "$library/$1" 2>/dev/null || true
}
picture="stream=codec_name,profile,width,height,pix_fmt,color_range,color_space,color_transfer,color_primaries"
sound="stream=codec_name,channel_layout:stream_tags=title:stream_disposition=default"
want() {
  local file="$1" kind="$2" entries="$3" expected="$4" got
  got="$(streams "$file" "$kind" "$entries")"
  [[ "$got" == "$expected" ]] || problems+=("$(basename "$file") has $kind streams '${got//$'\n'/; }', not '${expected//$'\n'/; }'")
}

# HDR10's static metadata on the first picture: the master's mastering display (P3 D65, 0.0001 to
# 1000 cd/m², within the steps each codec stores it in), and no content light level, which Netflix
# didn't publish.
hdr10() {
  local verdict
  verdict="$(ffprobe -v error -select_streams v:0 -read_intervals '%+#1' -show_frames "$library/$1" 2>/dev/null |
    awk -F= '
      function off(a, b) { return a > b ? a - b : b - a }
      /^side_data_type=/ { mastering = ($2 == "Mastering display metadata"); if ($2 == "Content light level metadata") light = 1; next }
      mastering && $1 ~ /_(x|y|luminance)$/ { split($2, part, "/"); value[$1] = part[1] / part[2]; seen = 1 }
      END {
        if (!seen) { print "no mastering display"; exit }
        if (light) { print "a content light level"; exit }
        # Each with how far it may be off, wider than the steps either codec stores it in.
        n = split("red_x 0.68 0.001 red_y 0.32 0.001 green_x 0.265 0.001 green_y 0.69 0.001 blue_x 0.15 0.001 blue_y 0.06 0.001 white_point_x 0.3127 0.001 white_point_y 0.329 0.001 max_luminance 1000 0.5 min_luminance 0.0001 0.00005", want, " ")
        for (i = 1; i < n; i += 3) {
          if (off(value[want[i]], want[i + 1]) > want[i + 2]) { print want[i] " " value[want[i]] ", not " want[i + 1]; exit }
        }
        print "ok"
      }')"
  [[ "$verdict" == ok ]] || problems+=("$(basename "$1")'s first picture has ${verdict:-no frames}")
}

for file in "$hevc" "$av1"; do
  [[ ! -e "$library/$file" || -s "$library/$file" ]] || problems+=("$(basename "$file") is empty")
done
if [[ -s "$library/$hevc" ]]; then
  want "$hevc" v "$picture" "codec_name=hevc|profile=Main 10|width=3840|height=2160|pix_fmt=yuv420p10le|color_range=tv|color_space=bt2020nc|color_transfer=smpte2084|color_primaries=bt2020"
  want "$hevc" a "$sound" "codec_name=eac3|channel_layout=5.1(side)|disposition:default=1|tag:title=Surround 5.1
codec_name=aac|channel_layout=stereo|disposition:default=0|tag:title=Stereo"
  want "$hevc" s stream=codec_name ""
  want "$hevc" d stream=codec_name ""
  hdr10 "$hevc"
fi
if [[ -s "$library/$av1" ]]; then
  want "$av1" v "$picture" "codec_name=av1|profile=Main|width=1920|height=1080|pix_fmt=yuv420p10le|color_range=tv|color_space=bt2020nc|color_transfer=smpte2084|color_primaries=bt2020"
  want "$av1" a stream=codec_name,channel_layout "codec_name=aac|channel_layout=stereo"
  want "$av1" s stream=codec_name ""
  want "$av1" d stream=codec_name ""
  hdr10 "$av1"
fi
# A file cut short still states the film's length, so the pictures it holds are counted.
if ((push)); then
  for file in "$hevc" "$av1"; do
    pictures="$(ffprobe -v error -select_streams v:0 -count_packets -show_entries stream=nb_read_packets -of csv=p=0 "$library/$file" 2>/dev/null | tr -dc 0-9)"
    ((${pictures:-0} == film_pictures)) || problems+=("$(basename "$file") holds ${pictures:-0} pictures, not the film's $film_pictures")
  done
fi
if [[ -n "$(find "$library" -path "$library/.cache" -prune -o \( \( -type d \! -perm -o+rx \) -o \( -type f \! -perm -o+r \) \) -print -quit)" ]]; then
  problems+=("some files are not readable by others; run chmod -R a+rX on $library")
fi
if ((${#problems[@]} > 0)); then
  printf '%s is not the HDR demo library:\n' "$library" >&2
  printf '  %s\n' "${problems[@]}" >&2
  exit 1
fi

if ((push)); then
  docker buildx build --platform linux/amd64,linux/arm64 -f "$dockerfile" -t "$tag" --push "$library"
else
  docker build -q -f "$dockerfile" -t "$tag" "$library" >/dev/null
fi
echo "$tag"
