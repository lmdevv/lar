#!/usr/bin/env bash
# Host-wide compute gate for heavy local runs (stack tests, Playwright, Docker builds, verify-media).
#
# Limits concurrent runs across worktrees using a fixed pool of flock slots and a MemAvailable
# floor checked outside the lock, so waiting for RAM never holds a slot. Exits 75 (EX_TEMPFAIL)
# when --no-wait or --timeout expires before a slot and the RAM floor are both available.
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: scripts/with-compute-slot.sh [options] [--] <command> [args...]

Options:
  --slots N         Maximum concurrent slots across worktrees (default: LAR_COMPUTE_SLOTS or 3)
  --min-free-mb N   Minimum /proc/meminfo MemAvailable in MiB before acquiring a slot; 0 disables
                    (default: LAR_MIN_FREE_MB or 4096)
  --timeout SEC     Wait up to SEC seconds, then exit 75 (default: wait indefinitely)
  --no-wait         Exit 75 immediately if no slot is free or RAM is below --min-free-mb
  --slot-dir DIR    Directory for lock files (default: LAR_COMPUTE_SLOT_DIR or <git-common-dir>/compute-slots)
  -h, --help        Show this help
EOF
}

is_nonneg_int() {
  [[ "$1" =~ ^[0-9]+$ ]]
}

slots="${LAR_COMPUTE_SLOTS:-3}"
min_free_mb="${LAR_MIN_FREE_MB:-4096}"
slot_dir="${LAR_COMPUTE_SLOT_DIR:-}"
timeout_sec=""
no_wait=0

while (($# > 0)); do
  case "$1" in
    --slots)
      (($# >= 2)) || { usage; exit 2; }
      slots="$2"
      shift 2
      ;;
    --min-free-mb)
      (($# >= 2)) || { usage; exit 2; }
      min_free_mb="$2"
      shift 2
      ;;
    --timeout)
      (($# >= 2)) || { usage; exit 2; }
      timeout_sec="$2"
      shift 2
      ;;
    --no-wait)
      no_wait=1
      shift
      ;;
    --slot-dir)
      (($# >= 2)) || { usage; exit 2; }
      slot_dir="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "with-compute-slot: unknown option: $1" >&2
      usage
      exit 2
      ;;
    *)
      break
      ;;
  esac
done

if (($# == 0)); then
  usage
  exit 2
fi

if ! is_nonneg_int "$slots" || ((slots < 1)); then
  echo "with-compute-slot: --slots must be a positive integer (got '$slots')" >&2
  exit 2
fi

if ! is_nonneg_int "$min_free_mb"; then
  echo "with-compute-slot: --min-free-mb must be a non-negative integer (got '$min_free_mb')" >&2
  exit 2
fi

if [[ -n "$timeout_sec" ]] && ! is_nonneg_int "$timeout_sec"; then
  echo "with-compute-slot: --timeout must be a non-negative integer (got '$timeout_sec')" >&2
  exit 2
fi

if ! command -v flock >/dev/null 2>&1; then
  echo "with-compute-slot: flock is required on PATH" >&2
  exit 1
fi

if [[ -z "$slot_dir" ]]; then
  common_dir="$(git rev-parse --git-common-dir 2>/dev/null || true)"
  if [[ -n "$common_dir" ]]; then
    common_dir="$(cd "$common_dir" && pwd)"
    slot_dir="$common_dir/compute-slots"
  else
    slot_dir="${TMPDIR:-/tmp}/lar-compute-slots"
  fi
fi

mkdir -p "$slot_dir"

mem_available_mb() {
  if [[ ! -r /proc/meminfo ]]; then
    echo ""
    return 0
  fi
  awk '/^MemAvailable:/ { printf "%d\n", int($2 / 1024); exit }' /proc/meminfo
}

deadline_sec=""
if ((no_wait == 1)); then
  deadline_sec=0
elif [[ -n "$timeout_sec" ]]; then
  deadline_sec=$((SECONDS + timeout_sec))
fi

acquired_slot=""
acquired_file=""
logged_wait=0

while true; do
  # Check MemAvailable before taking a lock so RAM pressure never parks an occupied slot.
  avail_mb=""
  if ((min_free_mb > 0)); then
    avail_mb="$(mem_available_mb)"
  fi

  if [[ -z "$avail_mb" ]] || ((avail_mb >= min_free_mb)); then
    for ((i = 1; i <= slots; i++)); do
      candidate="$slot_dir/slot-$i.lock"
      exec 9<>"$candidate"
      if flock -n 9; then
        acquired_slot="$i"
        acquired_file="$candidate"
        printf 'pid=%s started=%s cmd=%s\n' "$$" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >"$candidate"
        break
      fi
      exec 9>&-
    done

    if [[ -n "$acquired_slot" ]]; then
      break
    fi
    wait_reason="all $slots compute slots in $slot_dir are busy"
  else
    wait_reason="MemAvailable ${avail_mb} MiB is below --min-free-mb ${min_free_mb} MiB"
  fi

  if ((no_wait == 1)) || [[ -n "$deadline_sec" && "$SECONDS" -ge "$deadline_sec" ]]; then
    echo "with-compute-slot: unavailable ($wait_reason); exiting 75" >&2
    exit 75
  fi

  if ((logged_wait == 0)); then
    echo "with-compute-slot: waiting ($wait_reason)" >&2
    logged_wait=1
  fi
  sleep 0.25
done

# Run the command with FD 9 closed in the child so background descendants cannot pin the slot
# after the command exits, while this wrapper holds FD 9 until the managed command exits. Forward
# termination signals to the child and wait for it to stop before releasing the lock.
# LAR_COMPUTE_SLOT_HELD tells a command that takes slots of its own (verify-media.sh) that its
# caller holds one, so it does not wait for the slot it runs in.
child_pid=""
pending_sig=""
trap_fired=0

forward_signal() {
  local sig="$1"
  trap_fired=1
  if [[ -n "$child_pid" ]]; then
    kill "-$sig" "$child_pid" 2>/dev/null || true
  else
    pending_sig="$sig"
  fi
}

trap 'forward_signal TERM' TERM
trap 'forward_signal INT' INT
trap 'forward_signal HUP' HUP

LAR_COMPUTE_SLOT_HELD="$acquired_slot" "$@" 9>&- &
child_pid=$!

if [[ -n "$pending_sig" ]]; then
  kill "-$pending_sig" "$child_pid" 2>/dev/null || true
  pending_sig=""
fi

status=0
while true; do
  trap_fired=0
  set +e
  wait "$child_pid"
  wait_status=$?
  set -e
  if ((trap_fired == 1)); then
    continue
  fi
  status="$wait_status"
  break
done

: >"$acquired_file" 2>/dev/null || true
exit "$status"
