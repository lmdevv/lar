#!/usr/bin/env bash
# Compares same-named screenshots in two folders, such as two `ios matrix` runs, below the status
# bar (whose clock always differs). Prints `same` when no channel of any pixel moved by more than 2
# of 255, which image encoding does on its own, and the largest change otherwise. Exits 1 when any
# file differs, is missing from AFTER, or can't be compared, and when nothing was compared, so "the
# iPhone did not change" is a command, not a look.
#
#   compare-shots.sh BEFORE_DIR AFTER_DIR [GLOB] [--crop-top N]   GLOB defaults to *.png
#
# --crop-top leaves the top N pixels out. Without it, a screenshot whose exact pixel dimensions
# match an Apple iPhone portrait or iPad simulator loses its status bar (200 pixels on a tall iPhone
# in portrait, 40 on an iPhone SE, 64 on an iPad). Every other size, including landscape iPhones and
# web screenshots (desktop and mobile `--full`), is compared whole; pass `--crop-top 0` to compare a
# web screenshot taken at an exact simulator size whole.
set -euo pipefail

usage() { sed -n '8p' "$0" >&2; exit 2; }
crop="" dirs=()
while (($#)); do
  case "$1" in
    --crop-top)
      [[ "${2:-}" =~ ^[0-9]+$ ]] || { echo "--crop-top needs a number of pixels" >&2; exit 2; }
      crop="$2"
      shift 2 ;;
    --*) usage ;;
    *) dirs+=("$1"); shift ;;
  esac
done
((${#dirs[@]} == 2 || ${#dirs[@]} == 3)) || usage
before="${dirs[0]}" after="${dirs[1]}" glob="${dirs[2]:-*.png}" differ=0 compared=0
for dir in "$before" "$after"; do [[ -d "$dir" ]] || { echo "$dir is not a folder" >&2; exit 2; }; done

# A picture's WIDTHxHEIGHT. A file that isn't one fails, which ffprobe itself reports as 0x0.
size() {
  local found
  found="$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x "$1" 2>/dev/null)" || return 1
  [[ "$found" =~ ^[1-9][0-9]*x[1-9][0-9]*$ ]] && echo "$found"
}

# How many pixels of a screenshot the status bar takes, from exact Apple simulator pixel sizes.
status_bar() {
  case "$1" in
    1080x2340|1125x2436|1170x2532|1179x2556|1206x2622|1242x2688|1260x2736|1284x2778|1290x2796|1320x2868) echo 200 ;;
    828x1792) echo 100 ;;
    1242x2208) echo 60 ;;
    640x1136|750x1334) echo 40 ;;
    1488x2266|2266x1488|1536x2048|2048x1536|1620x2160|2160x1620|1640x2360|2360x1640|1668x2224|2224x1668|1668x2388|2388x1668|1668x2420|2420x1668|2048x2732|2732x2048|2064x2752|2752x2064) echo 64 ;;
    *) echo 0 ;;
  esac
}

# The largest change of any channel of any pixel below the top $3 rows.
largest_change() {
  ffmpeg -loglevel error -i "$1" -i "$2" -lavfi \
    "[0]format=rgb24,crop=iw:ih-$3:0:$3[a];[1]format=rgb24,crop=iw:ih-$3:0:$3[b];[a][b]blend=all_mode=difference,format=rgb24" \
    -f rawvideo - | node -e '
      let max = 0, bytes = 0;
      process.stdin.on("data", (chunk) => { bytes += chunk.length; for (const byte of chunk) if (byte > max) max = byte; });
      process.stdin.on("end", () => { if (bytes === 0) process.exit(1); console.log(max); });'
}

shopt -s nullglob
for file in "$before"/$glob; do
  [[ -f "$after/$(basename "$file")" ]] || { echo "gone  $(basename "$file")"; differ=1; }
done
for file in "$after"/$glob; do
  name="$(basename "$file")"
  [[ -f "$before/$name" ]] || { echo "new   $name"; continue; }
  compared=$((compared + 1))
  if ! was="$(size "$before/$name")" || ! now="$(size "$file")"; then echo "error $name (not a picture)"; differ=1; continue; fi
  if [[ "$was" != "$now" ]]; then echo "diff  $name (its size went from $was to $now)"; differ=1; continue; fi
  top="${crop:-$(status_bar "$now")}"
  if ((top >= ${now#*x})); then echo "error $name (--crop-top $top leaves nothing of $now)"; differ=1; continue; fi
  if ! max="$(largest_change "$before/$name" "$file" "$top")"; then echo "error $name (could not compare it)"; differ=1
  elif ((max <= 2)); then echo "same  $name"
  else echo "diff  $name (a pixel moved by $max of 255)"; differ=1; fi
done
((compared > 0)) || { echo "nothing to compare: no $glob is in both folders" >&2; exit 1; }
exit "$differ"
