# Hardware paths and the transcode benchmark

`S` stands for the helper, `.agents/skills/verify-media/scripts/verify-media.sh`; run every command from the repo root.

## Commands

`$S hardware [--side S] none|qsv|vaapi` needs a running side; `hardware-matrix` needs a side (or
cells on disk with `--grid-only`, which rewrites the grid after you delete or add a cell's folder);
`apple-check` reads a side's cells, a `--playlist URL`, or `FILE...` directly.
[Hardware transcoding](../features/hardware-transcoding.md) says how to run them for a PR and how
to read them. `$S transcode-bench [--source DIR|REV] [--label L]` needs no side and writes
`captures/verify/<run>/transcode-bench/<label>/`; `transcode-bench compare [--allow-dirty] A B`
sets two runs side by side. The rest of this page is about it.

`hardware-matrix` and `transcode-bench` wait for one of this host's
[compute slots](../SKILL.md#host-limits).

**NVIDIA.** `hardware`, `hardware-matrix`, and `transcode-bench` cover the CPU, Quick Sync, and VA-API,
and take no `nvenc`.
[NVENC verification](../../../../docs/nvenc-verification.md) has the device tests to run on a machine
with one, and what they showed on an RTX 3090.

## Measuring speed and quality

The grid says whether each stage works; `$S transcode-bench` measures how well and how fast each
encoder does it. It needs no side and no stack: it plans each encode with the service's own code
from a checkout, runs the service's ffmpeg arguments on this machine, and scores what they wrote.

- **Run it alone on a quiet host.** It holds the GPU and every CPU core for about 20 minutes on a
  16-core host, and a number taken beside another heavy job is not a measurement. It records the
  load average at its start, after the encodes, and at its end beside the table.
- **What one run measures.** For each ffmpeg build (`7.1`, the image's Debian build; `9`, the
  system's nixpkgs ffmpeg-full, which the NixOS module runs by default as `ffmpegPackage`, 9.0.2 on
  the owner's server where the repository's own nixpkgs pins 9.0.1, whose libplacebo fails to start
  its filter; `--ffmpeg9 DIR` names another, and the table says which), each path (`cpu`,
  `qsv`, `vaapi`), each codec (`h264`, `hevc`, `av1`), and each height cap (480, 720, 1080 lines),
  every scene below: the chain the service planned and its rate control (`8/crf`, `8/cbr`), VMAF
  and its 5th percentile, SSIM, the average bitrate, the highest planned segment's rate against the
  bitrate cap the plan set (`peak/cap`), whether a keyframe lands on each planned segment start,
  the time to the first fragment, frames a second, CPU seconds per second of video, and GPU engine
  seconds per second of video (video, video-enhance, render and compute). `--builds`, `--paths`,
  `--codecs`, `--sizes`, `--scenes` measure part of it; `--repeat N` runs each encode N times and
  keeps the medians, and `same_bytes` says whether the runs wrote the same bytes.
- **How it plans.** With the capability service of the checkout `--source` names (a folder, or a
  revision checked out into the work folder and removed at the end unless `--keep`), as a server
  that finished its warmup would. The target is one codec at up to 1920x1080, capped to the height,
  from the clip's first frame, with no audio. A row whose capabilities have not settled after 20
  minutes fails.
- **When a path is not the path.** A GPU path whose capabilities the build cannot prove plans its
  encode on the CPU, as the service would: a row whose encode does not run on its path is not run
  and reads `not-on-path: <chain>`. A chain the planner chooses for the path with stages elsewhere
  (a CPU decode, libplacebo between two moves for HDR) is the path's row; the per-row table prints
  every row's chain, which says where each stage ran, and its mode. A GPU row whose libplacebo tone
  map was rejected by its own probe (ffmpeg failing, where the Vulkan device check would name a GPU
  the host lacks) fails naming the probe's line, rather than measuring the tone map the service falls
  back to.
- **How it runs.** The image's ffmpeg 7.1 runs under bubblewrap from a root filesystem kept in
  `~/.cache/lar-verify-media/ffmpeg-image/`. `fps` and `cpu_s` leave out the program's start-up,
  `first_s` includes it, `steady_fps` starts at the first fragment. GPU engine time shows where a
  GPU spends its time and decides nothing: medians of identical bytes differed up to 2.5 times, and
  of 60 repeated GPU rows 5 differed by more than half. It is empty on the xe driver.
- **The scenes** are `SCENES` in `scripts/transcode-bench.mjs`, each with why it was chosen: a
  still, the most detail, the fastest, camera noise, and HDR10, about 12 s each, cut by stream copy
  and checked picture for picture against its file. None is taller than 818 lines, so the 1440 and
  2160-line rows of the bitrate table are not measured. A clip measures a session's start, not
  steady playback.
- **How it scores.** VMAF (`vmaf_v0.6.1`; its `neg` variant discounts sharpening, which no chain
  here does) and SSIM from ffmpeg-full 9 (the image's build lacks `libvmaf`), at the output's size
  and at the scene's. At the output's size VMAF reaches its ceiling on the fast scene (CPU H.264 at
  480 lines: 99.97 at 1260 kb/s and 99.95 at 1013, against 99.4 and 97.0 at the scene's size; 85.4
  at 616 kb/s, SSIM 0.977, 0.972, 0.957), so VMAF at the scene's size decides a rate control change.
  A row with dropped, repeated, or missing pictures fails (`re-paired +VMAF`): of the 392 slipped
  encodes the benchmark's checks built on the four SDR scenes (x264, x265 and SVT-AV1 at 480 lines,
  at the service's rates and at 300 kb/s), 229 fail, and each of the 163 that pass reads within 0.25
  of its pictures scored against the scene pictures its encoder was given. An encode in place gains
  only what the best of five scores lends it where neighbouring pictures are alike: up to 0.21 on
  the static scene at 300 kb/s, 0.04 at the service's rates, 0.02 on the moving scenes. Re-pairing
  reaches two pictures: a slip of three or more at once is read only in part. The bound holds the
  means; a 5th percentile, 13 of 256 pictures, moves more for the same pictures (up to 1.8 at the
  scene's size in a row that passes at 300 kb/s). The HDR scene stands apart: its reference is the
  CPU's Hable tone map, so it compares one path before and after a change, never two paths
  (libplacebo's BT.2390 scores 100.00 against it with SSIM 0.979).
- **A run that never starts.** A run with no fragment within 20 s (the service's own wait for a
  stream's first segment) or still going at 300 s is killed and its row fails with that reason.
- **Peaks and keyframes.** `keys` counts the planned segment starts with a keyframe, those one
  frame late (`1+5 late/6`), and extra ones (`+1 extra`). A clip cut by ffmpeg 9 starts a third of
  a microsecond off its frame, so its keyframes come a frame late, as for any such source in the
  service; one cut by 7.1 keys on time.
- **Failures read as failures.** A row that did not run or failed keeps no measure, and an `ok` row
  missing one fails naming it; a row that encoded and is not scored yet reads `not scored yet`. A scene, a plan, or a run that fails fails its own rows only, and
  the table is written as rows complete, so a run cut short keeps what it measured.
- **Read it.** `captures/verify/<run>/transcode-bench/<label>/` holds `results.tsv` (a row per
  encode), `results.json` (the rows, each plan with its ffmpeg arguments and the keys it waited on to
  settle, and the environment:
  the tool's and the source's revisions, the library, builds and their start-up, image, devices
  and drivers, the CPUs the run could use and any cgroup quota, the kernel, each scene's picture
  hash, file hash, first time and cutting ffmpeg, loads), and `results.md` (the environment, what the
  columns hold, a summary per build, path, codec, and size, and every row). A summary line's means
  are over the SDR scenes that measured, `1 of 2` when one did not, and names the others. The label
  defaults to the source's revision.
- **Before and after.** `$S transcode-bench --source origin/main --label before`, then
  `$S transcode-bench --label after` from the change's checkout, then
  `$S transcode-bench compare before after`. It refuses runs whose scenes hold other pictures or
  are other files of them, or whose builds, scorer or its build, CPU, CPUs the run could use or
  quota, kernel, GPU or its kernel or user driver, library, `--repeat`, or revision of this tool
  differ, and a run made with uncommitted changes to this tool unless `--allow-dirty` is given,
  naming which side; otherwise it says first where a build's Mesa shader cache was cold in one run
  and warm in the other (`first s` on its GPU paths moves with it), then prints one line per build,
  path, codec, and size with both runs' means over the scenes both measured, the scenes either left
  out, any chain, mode, output size, or bitrate cap that changed, and how many encodes changed bytes.
- **What the software encoders cost on real film** (the service's own chains at 1080 lines,
  measured on the Ryzen 9 5950X): CPU seconds a frame of the encode alone (3 s
  less 1 s of each run, less decoding, as at a 1920x1080 picture), on the benchmark's `fast` scene
  as it is and made 1080 lines tall and on its HDR10 scene, then one encode's wall-clock speed over
  a 12 s scene at normal priority, on all 32 threads and held to four cores by a cgroup
  (`AllowedCPUs=0-3`; `taskset` does not hold x265, which sets its own affinity).

  | encoder | 9.0.2 CPU-s/frame | 7.1.5 CPU-s/frame | 9.0.2 fps, 32 threads / 4 cores | 7.1.5 fps, 32 threads / 4 cores |
  | --- | --- | --- | --- | --- |
  | x264 | 0.050 to 0.070 | 0.051 to 0.062 | 163 / 92 | 154 / 91 |
  | x265 | 0.132 to 0.138 | 0.117 to 0.134 | 129 / 46 | 130 / 47 |
  | x265 Main 10, HDR10 | 0.202 (1080 copy) to 0.277 (1920x818) | 0.193 to 0.283 | 104 / 42 | 99 / 42 |
  | SVT-AV1 | 0.039 to 0.044 | 0.065 to 0.066 | 105 / 72 | 64 / 46 |

  The image's SVT-AV1 costs 1.5 to 1.65 times as much as ffmpeg 9.0.2's on the same scenes and
  runs at 0.6 times its speed. An easy scene costs about half a hard one at the same size. An
  encoder's cost a frame falls with fewer threads (on a made test picture,
  x265 on four cores cost half as much a frame as on 32 threads), so these figures are this
  machine's, not a size's.
