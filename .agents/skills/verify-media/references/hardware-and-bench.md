# Hardware paths and the transcode benchmark

`S` stands for the helper, `.agents/skills/verify-media/scripts/verify-media.sh`; run every command from the repo root.

## Commands

`$S hardware [--side S] none|qsv|vaapi` moves a running side to another `HARDWARE_ACCELERATION`:
Compose recreates its container with the GPU override or without it, keeping the data and the
port, and the command waits for health as `up` does. `$S hardware-matrix [--side S] [--paths
cpu,qsv,vaapi] [--rows ROW,...]` plays a fixture per video stage on each path through the
service's playback negotiation, judges the bytes it serves and where each stage ran, and writes
`captures/verify/<run>/hardware-matrix/grid.md`, `grid.tsv`, and `grid.json`, with each cell's
evidence beside them. `$S apple-check [--side S] [--paths P] [--rows R]` has AVFoundation on the
Mac read the bytes each cell was served, or the MP4 files named, and says whether it exposes a
video track, how many frames it decodes, and whether it calls the track HDR: a grid `PASS` checks
the bytes with ffmpeg only. `$S apple-check [--side S] --playlist URL` plays a stream the side
negotiated in AVPlayer on the Mac, through a forward of the side's port, and prints the range
AVPlayer read from its variant and the transfer of the frames it played.
`$S transcode-bench [--source DIR|REV] [--label L]` needs no side: it plans each encode with a
checkout's own service code, runs the service's ffmpeg arguments on both ffmpeg builds and every
path, and writes each encoder's quality, bitrate, peaks, keyframes, speed, and CPU and GPU time to
`captures/verify/<run>/transcode-bench/<label>/`; `transcode-bench compare [--allow-dirty] A B` sets two runs side
by side. [Hardware transcoding](../features/hardware-transcoding.md) says how to run the matrix and
`apple-check` for a PR and how to read them, and the rest of this page is about the benchmark.

`hardware-matrix --grid-only` judges nothing new: it rewrites the grid from the cells already on
disk, without a side, after you delete or add a cell's folder.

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
- **How it plans.** It imports `apps/media/src` of the checkout `--source` names (a folder, or a
  revision it checks out into the work folder, installs, and removes at the end unless `--keep`),
  starts the capability service on the build and path under test, and asks it to resolve each
  encode with a budget long enough for every probe its cheapest chain needs, each probe under the
  service's own time limit. The warmup probes the keys of the other chains in the background, and a
  probe that runs out of time decides nothing until its retry, so the plan resolves again every few
  seconds until every key of any chain it could plan is settled, as a server that finished its
  warmup has them; a row whose keys have not settled 20 minutes after its build and path's planner
  started fails. Each planner records the keys the service refused and those left unsettled, with
  the newest evidence of each. The encode rung of the decision
  then plans for a client that plays only that codec at up to 1920x1080, capped to the height and
  declaring no level, and `hlsCommand` renders the arguments of a session that starts at the clip's
  first frame (`firstRun`, which sets every field the service's `HlsCommand` declares; a test
  checks it). The clips carry no audio, so the CPU time leaves out the audio decode and AAC encode
  a session runs in the same process. The service is stopped before the first encode.
- **When a path is not the path.** A GPU path whose capabilities the build cannot prove plans its
  encode on the CPU, as the service would: a row whose encode does not run on its path is not run
  and reads `not-on-path: <chain>`. A chain the planner chooses for the path with stages elsewhere
  (a CPU decode, libplacebo between two moves for HDR) is the path's row; the per-row table prints
  every row's chain, which says where each stage ran, and its mode. A GPU row whose libplacebo tone
  map was rejected by its own probe (ffmpeg failing, where the Vulkan device check would name a GPU
  the host lacks) fails naming the probe's line, rather than measuring the tone map the service falls
  back to.
- **How it runs.** The image's ffmpeg runs from its root filesystem, exported once per image into
  `~/.cache/lar-verify-media/ffmpeg-image/`, under bubblewrap with the GPU's `/dev/dri` and a
  minimal `/dev`, and with the environment the service in the image gives its tools; ffmpeg 9 runs
  with the environment the service picks from this shell's (`toolEnvironment`), which its probes
  got too. Both get Mesa's shader cache under the build's data folder (the table says whether it
  was warm) and libplacebo's shader cache on a build with that option, and both end with the
  benchmark. Each run has `-benchmark` added and its log level raised to `info`, which prints the
  line: `fps` and `cpu_s` are the encode's own, from the start of transcoding to its end, without
  the program's start-up, which differs by build and is given per build in the table's head.
  `first_s` is from starting the program to its first fragment (watched), start-up included, as a
  viewer waits it, and `steady_fps` the pictures after the first segment over the time from the
  first fragment to the end. GPU engine time comes from the run's DRM descriptors, read every
  5 ms (the last 5 ms are not counted); a GPU row whose counters were never read fails, and on the
  xe driver, which counts cycles, the engine columns stay empty. One reading of a row repeats to
  within a factor of two (of the published run's 60 GPU rows run twice with the same bytes, 5
  differ by more than half), and even `--repeat 3`'s medians differed up to 2.5 times between two
  runs of identical bytes (16 of 167 GPU rows by more than 1.5 times): engine time shows where a GPU
  spends its time and decides nothing.
- **The scenes.** Five stretches of the demo library (`SCENES` in `scripts/transcode-bench.mjs`),
  each from a keyframe to the keyframe nearest 12 s on (10.7 to 12.4 s), cut by stream copy so
  each encoder reads the source's own codec and a GPU path decodes it on the device, in the
  source's own kind of container (MP4 for MP4 and QuickTime, Matroska for Matroska), so its times
  are the source's. The cut (`scripts/transcode-bench-clips.mjs`) takes every packet decoded from
  the first keyframe up to the one that ends the stretch, by decode time on the file's own clock:
  a keyframe decodes before it shows, and a Matroska seek lands on the cue before, so the cut reads
  to it rather than seeking. Each of the clip's pictures must hash equal to the library file's own
  from the scene's start, decoded by the same ffmpeg, or that scene's rows fail and the others
  run. Each clip is recorded with its file's hash, its first picture's time, and the ffmpeg that cut
  it (the image's 7.1 for the demo library, ffmpeg 9 for a folder): the same pictures cut by 7.1
  start at 0.041000 s and by 9 at 0.041667 s, and the keyframes and bitrate follow that time (see
  peaks and keyframes). They were chosen by ITU-T P.910's spatial and temporal information,
  measured per frame at half size over the titles the scan lists (`TITLES` in
  `scripts/transcode-bench-scenes.mjs`; its `scan`, `rank`; `stats` gives each scene's figures over
  its span), by hand among the two windows `rank` lists first for each corner (`fast` its first, the
  other three its second; `grain`'s has one cut frame, where `rank` asks for none): a still
  landscape (`static`, Cosmos Laundromat at 74.7 s), the most detailed stretch
  (`detailed`, Cosmos Laundromat's laundromat at 570.7 s), the fastest without a cut (`fast`, Tears
  of Steel at 272.1 s, live action), live action shot on video with its noise (`grain`, Pioneer One
  at 612.7 s), and HDR10 (`hdr`, the Feature Test's HDR10 version at 250.875 s). They span the
  corners of that plane, where rate control fails in different ways (bits wasted on a still,
  detail lost in texture, blocks in motion, noise eating the budget), in animation and live
  action, and in HDR. No scene is taller than 818 lines, so the 1440 and 2160-line rows of the
  bitrate table are not measured; Sol Levante, the library's 2160-line HDR10 title, is in none.
- **What a clip measures.** A session's start: segments of 1, 1, 2, 2, 2 s and the rest, six
  keyframes in 12 s where steady playback's 4 s segments have three, so on the static scene, where
  keyframes are most of the bits, `avg_kbps` is a start's rate, not steady playback's. `peak/cap`
  takes the highest segment's rate against `-maxrate`: a 1 s segment that opens with a keyframe may
  hold the 2 s buffer as well, up to three times the cap within the VBV. Per-second figures divide
  by the clip's span (`seconds`).
- **How it scores.** One scorer for every build: VMAF (`vmaf_v0.6.1`) and ffmpeg's SSIM (`All`)
  from the ffmpeg-full 9 above, since the image's build has no libvmaf; the run stops before any
  encode if the scorer lacks a filter it needs. libvmaf runs on one thread a pass, half the CPUs'
  worth of passes at a time (`--jobs`): on four threads, libvmaf 3.0.0 aborted 20 of 3,100 runs on
  corrupted memory, at every size from 160x90 to 852x480, and none of 1,900 on one. Each output is compared at its own size with its
  scene scaled to that size (bicubic), so a score measures what the encode lost at that size, and
  the path's scaler; a 480-line score is not what a 1080p screen would show. A third pass scores
  the output scaled up (bicubic) to the scene's own size (`vmaf_scene`, `VMAF at scene size`), as
  a screen the scene's size shows it. At the output's size VMAF reaches the model's ceiling on the
  fast scene: CPU H.264 at 480 lines scores 99.97 and 99.95 at 1260 and 1013 kb/s, where at the
  scene's size it scores 99.4 and 97.0 (85.4 at 616 kb/s; SSIM 0.977, 0.972, 0.957). VMAF at the
  scene's size decides a rate control change; VMAF at the output's size stays beside it as what the
  encode lost at its own size, which alone cannot show what a lower rate costs the hardest scene. Both are put on one
  time base and restamped by place (`scoreGraph`): stamped on their own time bases, the two round
  the same place to different ticks, and libvmaf and ssim, which pair by time, compare some
  pictures with a neighbour. Whether a picture out of place moved a row's figures is then measured
  directly (`repairOf`): at the scene's size the output is also scored with itself, then the scene,
  one and two pictures on, and each picture paired with whichever scores best of its own scene
  picture and those two either side. A row fails where that would raise VMAF at the scene's size
  by more than 0.25 or SSIM by more than 0.001 (`re-paired +VMAF` prints the VMAF gain), and
  stands otherwise, however many pictures a neighbour beats. A picture dropped and another
  repeated displaces every picture between the two, as a rate conversion that drops and repeats
  does, and re-pairing gains back what they lost: of the 392 slipped encodes the benchmark's checks
  built on the four SDR scenes (x264, x265 and SVT-AV1 at 480 lines, at the service's rates and at
  300 kb/s), 229 fail, and each of the 163 that pass reads within 0.25 of its pictures scored
  against the scene pictures its encoder was given. An encode in place gains only what the best of
  five scores lends it where neighbouring pictures are alike: up to 0.21 on the static scene at 300
  kb/s, 0.04 at the service's rates, 0.02 on the moving scenes. Re-pairing reaches two pictures: a
  slip of three or more at once is read only in part. The bound holds the means; a 5th percentile,
  13 of 256 pictures, moves more for the same pictures (up to 1.8 at the scene's size in a row that
  passes at 300 kb/s). `vmaf_v0.6.1` is VMAF's default model, trained for a 1080p screen viewed at
  three picture heights; its `neg` variant discounts sharpening, and no chain here sharpens. The HDR scene's
  reference is mapped to SDR as the CPU path maps it (Hable, through zscale), so a GPU path whose
  tone map is libplacebo or Intel's also pays for its curve: the summary keeps that scene out of
  its means and prints its VMAF apart, headed `HDR VMAF vs CPU tone map`, a measure of one path
  before and after a change, not of which tone map looks better: libplacebo's BT.2390, brighter
  than Hable, scores 100.00 against it with SSIM 0.979, as `vmaf_v0.6.1` takes added contrast for
  quality. An output with more or fewer pictures than its scene, or
  whose pictures VMAF or SSIM did not all compare, fails the row, never scores it.
- **A run that never starts.** A run with no fragment within 20 s (the service's own wait for a
  stream's first segment) or still going at 300 s is killed and its row fails with that reason.
- **Peaks and keyframes.** A segment's rate is the bytes of the packets it presents over its
  planned length, from ffprobe's reading of the init segment and fragments joined. The service
  starts each segment it serves at its first keyframe, so `keys` counts the planned starts with a
  keyframe within half a frame and those whose keyframe comes a frame late (`1+5 late/6`), and
  any keyframe that opens no segment (`+1 extra`, such as one on a run's second frame); a start
  with neither leaves its segment empty. The column depends on the clip's first time: the service
  forces each planned start written to six decimals, so a start that is no whole microsecond (a
  multiple of 1/24 s, where a clip cut by ffmpeg 9 starts) is forced a third of a microsecond after
  its frame, and that segment's keyframe comes a frame late, as for any such source on main. A clip
  cut by the image's 7.1 starts at 0.041000 s, under its frame's slot, and keys on time.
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
- **What the software encoders cost on real film** (the service's own chains at 1080 lines, on the
  Ryzen 9 5950X, measured for step 7's CPU limits): CPU seconds a frame of the encode alone (3 s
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
  runs at 0.6 times its speed. An easy scene costs about half a hard one at the same size (PR 319's
  checks). An encoder's cost a frame falls with fewer threads (on the step's made test picture,
  x265 on four cores cost half as much a frame as on 32 threads), so these figures are this
  machine's, not a size's.
