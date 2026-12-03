# Hardware transcoding

When a device can't play a file as it is, the media service converts the video for it: it decodes
the source, deinterlaces, scales, maps HDR to SDR or keeps it for a screen that shows it, burns in
an image or a text subtitle, and encodes H.264, HEVC, or AV1, on the CPU or on an Intel GPU through
Quick Sync (`qsv`) or VA-API (`vaapi`). The hardware matrix plays one fixture per stage on each path through the service's own
playback negotiation, reads the bytes it serves, and records which stage works on which path, with
the evidence of where it ran.

## Sub-features

- `hw-decode` decodes a source the device can't play: generated HEVC 8-bit SDR for an H.264-only
  browser.
- `hw-deinterlace` makes the interlaced MPEG-2 version progressive.
- `hw-scale` scales the 818-line H.264 version down to a 480-line quality cap, and
  `scale-variable-rate` a generated phone-style MP4 (4 s at 60 fps, then 12 s at 15 fps) down to
  240 lines, through to its last segment.
- `hw-hdr-to-sdr` maps the HDR10 HEVC version to BT.709 SDR for an SDR browser, and each kind of
  HDR source the table of source colours decides for (`apps/media/src/playback/source-colours.ts`):
  generated colour patches in HDR10 (`hdr-to-sdr-patches`) and HLG (`hdr-to-sdr-hlg`), and Dolby
  Vision 8.1 and 8.4 (the HDR10 and HLG patches re-encoded with the RPUs of fetched samples, an
  iPhone's recording for 8.4),
  7 (one picture with its enhancement layer), and 5 (Apple's HLS example), the last fetched (below).
  Quick Sync's and VA-API's paths map with libplacebo (BT.2390, on a Vulkan device derived from the
  render node's) where it is proven and keeps up at the output's height (`PLACEBO_THROUGHPUT` in
  `video-ops-intel.ts`), else with the GPU's own tone map; Dolby Vision 5 keeps libplacebo at any
  size. The CPU maps with zscale and Hable, and refuses Dolby Vision 5
  (`dolby-vision-not-convertible`), which only libplacebo reads. libplacebo's probe fails when
  ffmpeg opens a Vulkan device that is not a GPU's (`software`, `virtual`, or unknown in its
  verbose log), and reads its picture back in colour: the HDR probe clips are patches, and the
  grays must stay neutral and in order and each primary its own hue.
- Where libplacebo keeps up: it must sustain 2.5 times the source's frame rate at the output's
  height (the rate a variable-rate file peaks at; 60 for an unknown rate), by the Arc A380's
  figures, the lower of ffmpeg 7.1 and 9. Every card is held to the Arc's figures, measured on no
  other card. The tallest output it maps:

  | Source rate | Quick Sync | VA-API |
  | --- | --- | --- |
  | 23.976, 24, 25 | 1080 lines | 1440 lines |
  | 30 | 1080 lines | 1080 lines |
  | 50 | 720 lines | 480 lines |
  | 60, or unknown | 480 lines | none (Intel's own; HLG on the CPU) |
- `scale-bt601`, `scale-bt2020`, and `scale-full-range` scale SDR patches in BT.601, BT.2020, and
  full range to 720 lines: their colour is carried, tags and pixels as the source's.
- `hw-keep-hdr` keeps an HDR source's HDR for a device on an HDR screen (`hevc-hdr`: HEVC Main 10
  in HDR10 and HLG on a screen that shows both, and no H.264, so the CPU encodes HDR for it too),
  capped to 720 lines so it must encode: the HDR10 patches (`keep-hdr`), the HLG patches
  (`keep-hdr-hlg`), Dolby Vision 8.1 (`keep-hdr-dv81`, served as its HDR10 base layer), and
  an iPhone's Dolby Vision 8.4 recording copied in a loop into MP4 with its own timing (`keep-hdr-dv84`,
  served as its HLG base layer, its variant stating the 29.970 its encode runs at, not the probe's
  29.985 average; no patches, so no colour check), and with no cap the HDR10 patches in AV1 (`keep-hdr-av1`), a codec the device does not
  play, come out HEVC Main 10 in the source's colour with its static metadata, under a
  multivariant playlist whose one variant states the range and the stream's own frame rate, on
  each path, with no tone map. A kept
  stream carries no side data but what an SDR stream may and the static kinds true of the kept
  picture (`KEPT_HDR_SIDE_DATA`: HDR10's mastering display and content light levels, an iPhone
  HLG's viewing environment).
- `hw-burn-in` draws the DVD (image) subtitle track into the picture: on a GPU path with the GPU's
  overlay (`overlay_qsv`, `overlay_vaapi`), the subtitle's frames decoded on the CPU and uploaded,
  the picture never leaving the device. `subtitle-burn-in-pgs` does the same with a generated PGS
  track (`pgs.mjs`) whose 1920x1080 canvas is scaled to a 1920x800 picture's height and centred.
  `subtitle-burn-in-text` draws a generated styled ASS track
  (positioned, coloured, in the block font the file attaches) with libass, on the CPU on every path,
  a GPU path downloading the picture for it and uploading it again.
- `hw-encode-h264`, `hw-encode-hevc`, and `hw-encode-av1` encode for a device that plays only that
  codec (H.264 under a 4 Mb/s cap, since an H.264 browser plays the source as it is).
- `hw-hybrid` runs one stage of a GPU path on the CPU where the device can't do it, as the service
  plans from what it proved: `hybrid-cpu-decode` decodes generated 10-bit H.264, which Intel media
  engines don't decode, on the CPU and scales and encodes on the GPU.
- `hw-path` shows where each stage ran: the ffmpeg arguments inside the container, that ffmpeg's
  GPU engine time, the encoder's fingerprint in the bytes, the negotiated mode, and the service's
  `Stream.mode_changed` records.

## How to get to it (user POV)

- The web and iOS players: play a title the device can't play as it is. The web player's `Stream
  info` names the mode (`Transcode`) and where each stage ran (`Stages`).
- Terminal: `media movies stream <title> [--version N] [--max-height N] [--burn-subtitle e3]` prints
  the negotiated mode, the stages (`stages: Decode · QSV, Subtitle · CPU → QSV, Encode · QSV`), the
  subtitle tracks with the one burned in marked, and any change of the chain.
  `media admin server status` prints the ffmpeg build, the devices, and every capability with its
  status, evidence, and quarantine.
- The owner: `HARDWARE_ACCELERATION` (`auto`, `none`, `qsv`, `vaapi`) with
  `deploy/compose/compose.qsv.yaml` or `compose.vaapi.yaml`, which pass `/dev/dri` through, or the
  NixOS module's setting. `/api/health` reports the encoder in use as `hardwareAcceleration`; the
  admin Server page shows the GPU and how many capabilities are verified, unsupported, and
  quarantined.

## Driving it with verify-media

Preconditions:

- A side up with setup on the demo library: `$S up --no-seed` is enough, since the matrix plays as
  Lucía. Each path but `cpu` needs a render node on the host (`/dev/dri/renderD*`).
- No other heavy job on the host: the grid restarts the side's container for each path and
  transcodes for half a minute on each, about two minutes in all on a 16-core host with an Arc A380,
  plus a minute the first time for the generated fixture's scan.

- **Pick the path at up.** `$S up --hardware qsv` starts the side with `HARDWARE_ACCELERATION=qsv`
  and the host's `/dev/dri` passed through by `compose.qsv.yaml`; `vaapi` uses
  `compose.vaapi.yaml`, and `none` runs on the CPU with no device. Without `--hardware` the side
  runs the service's default, `auto`, with no device, so software.
- **Switch a running side.** `$S hardware [--side S] none|qsv|vaapi` has Compose recreate the
  side's container with the other setting, with the same data and port, waits for health, and
  prints `after: HARDWARE_ACCELERATION=qsv; the media service reports qsv`. `$S doctor` and
  `$S status` show the setting.
- **Run the grid.** `$S hardware-matrix [--side S]` measures every row on `cpu`, `qsv`, and `vaapi`
  in turn, switching the side to each path first, prints `grid.md`, and leaves the side on the last
  path. `--paths qsv,vaapi` or `--rows encode-hevc,scale` measure part of it; the cells it skips
  keep their last result. `--grid-only` rewrites the grid files from the cells on disk, with or
  without a side.
- **Before and after for a PR.** Rebase onto main first: the before side is
  `ghcr.io/lmdevv/media:main`. Run one side at a time to spare the host: `$S up --no-seed`,
  `$S hardware-matrix`, `$S down --side after`, then `$S up --side before --no-seed`,
  `$S hardware-matrix --side before`, `$S down`. `grid.md` then shows both sides and a
  `What changed on the after side` table. A PR that turns a cell green shows that cell going from
  `NOT-BUILT` or `FAIL` to `PASS`, and no other cell changing.
- **Read the grid.** `captures/verify/<run>/hardware-matrix/grid.md` has, per side, a stage-by-path
  table of verdicts, the passes per path, and one line of evidence per cell. `grid.tsv` has one line
  per cell (`side stage row path verdict evidence measured cell`), and `grid.json` the same as JSON.
  - `PASS`: the output is right and the stage ran on that path.
  - `FAIL`: the stream broke, the output is wrong (size, rate, timeline, tags, picture), or the
    stage ran somewhere else, such as in software on a GPU path. The evidence names which. Every
    transcode cell also checks that each frame of the start and the seek shows the source's picture
    for its time (`picture-time`) and that the sound starts where the source's does there
    (`audio-start`). A check that could not measure (thumbnails or ffprobe that came back empty or
    failed, a frame length it can't know) fails with `could not measure` and the reason.
  - `NOT-BUILT`: the service answered correctly but did not do the stage: it refused with a reason
    the row lists (`no-transcode-target`), or the output lacks the stage (combing left in, H.264
    where only HEVC plays).
  - `SKIPPED`: the fixture or the device is absent. Neither `NOT-BUILT` nor `SKIPPED` counts as a
    pass.
- **Check Apple playback.** A `PASS` checks the served bytes with ffmpeg alone, and an init segment
  AVFoundation refuses still probes and decodes in ffmpeg, so it is no proof that Apple's players
  open the stream. `$S apple-check [--side S] [--paths cpu,qsv,vaapi] [--rows encode-hevc,...]`
  sends each cell's `start.mp4` and `seek.mp4` to the Mac (`MAC_HOST`, as `ios up` uses), compiles
  `scripts/apple-check.swift` there, and prints a line per file: `cpu-encode-hevc-start.mp4
  video=true frames=96 hdr=false transfer=ITU_R_709_2` when AVFoundation exposes a video track,
  decodes that many frames, and calls the track SDR with BT.709's transfer, `video=false frames=0`
  when it refuses the track (AVPlayer then says "Cannot Open"). It fails unless every file shows
  video and decodes a frame. When the Mac can't run it, every file reads `not checked`, never
  passed. `$S apple-check FILE...` checks any MP4s, such as an init segment with fragments
  appended. AV1 needs a Mac that decodes it (M3 or later, A17 Pro or later on iPhone); the M4 here
  does. Put its lines beside the grid's in the PR.
- **Play an HDR stream in AVPlayer.** `$S apple-check --playlist URL` takes a playlist URL the side
  answered (`media movies stream <title> --client hdr --max-height 1080`, or a negotiation's
  `url`), forwards the side's port to the Mac, and has AVPlayer play it there for 6 s, muted:
  `variant range=pq codecs=hvc1` is the range AVPlayer read from the multivariant playlist, and
  `played status=ready size=1280x720 frames=144 transfer=SMPTE_ST_2084_PQ primaries=ITU_R_2020
  eligible=true` what it played and whether the Mac's display presents HDR.
- **Read a cell.** `<side>/<path>/<row>/cell.json` holds the verdict, each check with its class
  (`stage`, `output`, `path`) and evidence, and what was observed: the negotiation, each fetch's
  segments and ffprobe facts, each ffmpeg run's arguments and engine time, and the service's log
  records for the session. Beside it are the bytes served (`start.mp4`, `seek.mp4`), ffprobe's
  JSON, `negotiate.json`, `ffmpeg-watch.txt`, `service-log.jsonl`, and the stage's own analysis:
  `idet.txt`; `picture.txt` with `output-240.png`; or `output-108.png`, `source-108.png`, and
  `changed-108.png` (the pixels the subtitle changed). `timing.txt` has each fetch's frame counts
  against the source and the first frames that failed, with how far their best match lies.
- **Add a row.** A stage, a path, or a hybrid row (a CPU decode feeding a GPU encode, say) is an
  entry in `scripts/hardware-matrix.mjs`. A hybrid row's id starts with `hybrid-`, and its `work`
  pins the operation that runs elsewhere (`decode: "cpu"`); that operation is judged by the run's
  arguments alone, since the run's other stages hold the GPU. A row needs a fixture in `FIXTURES` (a demo library version, or one
  generated with the side's ffmpeg), a client in `PROFILES`, a row in `ROWS` with its request, its
  checks, and `work` (where each operation must run), and for a new operation its rule in `WORK`.
  `node --test .agents/skills/verify-media/scripts/hardware-matrix.test.mjs` checks the table.
- **Proof.** Put `grid.md`'s tables in the PR's Verification section, and the evidence lines or the
  whole `grid.md` in a PR comment. Keep `start.mp4` and `seek.mp4` out of the PR; they are the demo
  films' frames, at a few MB each.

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

## Gotchas

- `picture-time` judges every frame of a fetch alone, against the source frame shown at its time
  (96x28 gray thumbnails of the top 70 % of the picture, through the reference tone map for an
  HDR row). That source frame is flat (gray levels spreading under 1), pictured (10 or more), or
  too faint to place (between: a fade, where the GPU tone maps render the Feature Test's opening
  near black while the CPU does not). Over a pictured frame the output must correlate 0.7 or more
  with it within a frame of the source's rate, and within 0.01 of its best match within 3 s; over a
  flat frame it must not show a picture; a too-faint frame is not judged. One failing frame per
  fetch is tolerated, wherever it falls. Only pictured frames carry timing, so a fetch whose source
  is pictured in under 60 % of its frames is `could not measure`: black from end to end is no
  evidence. The evidence says how many were pictured, flat, too faint, and failed.
  - The margin of 10 is measured: on 8,160 served frames of every path, the highest source spread
    at which an output showed no correlatable picture was 6.78 (both GPU tone maps in that fade;
    the CPU 2.25, the plain scales 0.52 at most).
  - The share of 60 % is measured too: every row's start and seek fetches are pictured in 90 % of
    their frames or more (the least, the burn-in seek at 104 s, 90 to 93 %, with a dim stretch; the
    rest 100 %).
  - The Feature Test rows start at 36 s: its first 4 s are a black opening and a fade with no
    pictured frame, while from 36 to 42 s every frame of every version is pictured, the dimmest at
    a spread of 42.9 (the HDR10 version through the reference tone map; 59.9 in the others). It is
    a plain start at that position, on the 4 s segment grid, and no row's seek. Position 0 stays
    covered by the rows whose generated fixtures are pictured from their first frame (spreads 49 to
    63): `decode`, `hybrid-cpu-decode`, `scale-variable-rate`, and the colour patch rows.
  - Left alone, ffmpeg 7.1's Quick Sync filters hold a first picture for 41 frames (Matroska,
    1.7 s) to 666 (the Feature Test's MP4, 27.7 s) with every timestamp right, which the other
    checks pass.
- `audio-start` measures the served sound against the source's own track at the fetch's position
  (the stream negotiation chose): it must start by the time the source sounds at the first picture,
  and no earlier than the source sounds at the first decoded video packet (the muxer cuts there when
  the encoder reorders, at most four frames before the picture), within one audio frame of its
  codec and sample rate (1024 samples for AAC). A source whose track starts late passes when the
  output keeps that delay.
- What the two checks do not judge, each shown by a made-up case fed to them:
  - `picture-time` places a picture by how well it matches, so a picture that barely changes (a
    still, or a small marker moving on a still background) matches at every offset and hides one.
    The rows' stretches move enough: with the frame-rate restatement stripped from the Quick Sync
    chain, all four affected cells fail on the 40-frame hold.
  - It does not judge tone. An output crushed to nearly one gray level still matches its source
    and passes, and a shape fainter than a spread of 10 over a black source passes.
  - A variable-rate source whose last picture lasts past the end of the fetch reads `could not
    measure` for the frames under it.
  - `audio-start` reads a gap inside the source's audio from its packets' durations, which an MP4
    can state across the gap, and takes an Opus frame for 20 ms. The rows negotiate AAC from
    sources whose audio has no gap.

- ffmpeg 7.1, the image's, writes an empty sample dependency box (`sdtp`) into a fragmented
  stream's init segment for an encoder that marks pictures disposable (libx265's non-reference
  B-frames, libsvtav1's non-reference pictures), and AVFoundation then hides the video track. The
  media service drops that box from `init.mp4` as it serves it; a grid run's cells hold the bytes
  as served, so `apple-check` sees what a device gets. NixOS's ffmpeg 9 writes no such box.

- Switching paths restarts the side's container, Convex inside it included: the browser host and
  CLI sessions carry on, but a page open in the browser reconnects.
- The decode row plays a generated fixture, made once per side with the side's image's ffmpeg into
  the side's state and mounted at `/media/verify-fixtures`; the matrix scans it into a `Verify
  fixtures` library. A side that `up` started without that mount marks the row `SKIPPED`: run
  `down` and `up` again.
- GPU engine time comes from each ffmpeg's DRM fdinfo, read inside the container as the media
  service's user: `drm-engine-*` nanoseconds on i915, `drm-cycles-*` on xe. Decode and encode share
  the video engine, so a GPU decode also needs `-hwaccel <path> -hwaccel_output_format <path>`,
  which fails the run, not silently, when the GPU can't decode the source.
- The service probes `qsv` and `vaapi` set explicitly as it does `auto`, stage by stage.
  `/api/health` reports the first of them with a verified encoder, so it reads `none` until the
  probes finish and when the device can't encode. The cells, not the health line, say whether the
  GPU did the work.
- The hdr-to-sdr bounds (`picture`) compare the picture with a software Hable tone map of the same
  frames: a different tone curve passes, and a black, washed-out, blown-out, or tinted picture
  fails. Dolby Vision 5's row reads that reference from Apple's HDR10+ rendition of the same
  pictures (`dv5-apple-hdr10plus`), since read as HDR10 its own IPT samples are green and purple.
- `colour` reads a fetch's picture a second after the seek, converted to BT.709 R'G'B' by its own
  tags, and compares 32 patches (`colour-patches.mjs`, `patches.tsv` beside the cell) with what they
  should be. For HDR the reference is libplacebo's BT.2390 (constant, no contrast recovery,
  perceptual gamut mapping) of the generated fixture, read once on Mesa's lavapipe with nixpkgs'
  ffmpeg-full 9.0.2 (libplacebo 7.387) and kept in `REFERENCES`, so it runs on no path under test; for SDR it is the source's own picture. A dark
  gray's luma must lie within 8 codes (3 for SDR) and every other patch within 10 in CIEDE2000 (3
  for SDR); grays stay neutral (a* and b* within 3), and neighbouring grays the reference tells
  apart by 4 codes stay 2 apart, so crushed shadows and clipped highlights fail. CIEDE2000 hardly
  tells a crushed black from a right one, hence luma for dark grays; for dark colours it is the
  measure, as a few codes of a minor channel move luma far more than the colour (dark red at luma
  10 against 19 is 0.9 in CIEDE2000).
  - The reference depends on libplacebo's version: the image's (7.349, ffmpeg 7.1.5) rendering
    the same frames on lavapipe lies within 4.6 (HDR10, bright green) and 5.0 (HLG, bright blue)
    of `REFERENCES`, dark grays within 5.4 luma. A tone map near the bound passes against one and
    fails against the other: the CPU's Hable oversaturates bright saturated HLG, 9.5 from
    `REFERENCES` and 14.8 from the 7.1 rendering.
  - Measured on ffmpeg 7.1 and 9 alike: the CPU's Hable lies within 6.5 (HDR10) and 9.6 (HLG) of the
    reference; Intel's own tone map, Quick Sync's and VA-API's identical, maps 0.5 cd/m² to luma 3
    where 16 is right and 100 cd/m² to 130 where 174 is (up to 18 in the mid-tones), and passes on
    HLG (9.6); libplacebo on the GPU is the reference itself.
  - Remake `REFERENCES` after changing the patches or the fixtures' encode: run each fixture through
    `libplacebo=format=yuv420p:colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv:tonemapping=bt.2390:peak_detect=0:contrast_recovery=0`
    with ffmpeg-full 9.0.2 on lavapipe (`VK_ICD_FILENAMES` naming Mesa's `lvp_icd`, and
    `-init_hw_device vulkan=vk:0 -filter_hw_device vk`, since libplacebo picks no CPU device itself)
    and read the patches back with
    `node colour-patches.mjs read`.
- `hdr-metadata` fails a stream or first picture that carries any side data but the encoder's own
  unregistered SEI (`SDR_SIDE_DATA`): mastering display, content light level, HDR10+, Dolby Vision,
  an ambient viewing environment, or a kind not met yet; `sdr-tags` also wants limited range; `source-tags`
  wants an SDR source's transfer, primaries, matrix, and range carried.
- A `keep-hdr` row's checks: `hdr-kept`, the stage, wants a 10-bit output tagged in the source's
  own transfer (PQ or HLG), primaries, matrix, and range; `hdr-static` wants HDR10's mastering
  display and content light level, on the stream or its first picture, equal to the source's (none
  for HLG) and no HDR10+ or Dolby Vision metadata; `variant` reads each fetch's `index.m3u8` as a
  multivariant playlist and wants its `VIDEO-RANGE` the stream's, its `CODECS` the codec string of
  the init segment's own `hvcC` and the audio's, and its `RESOLUTION` and `FRAME-RATE` the stream's
  (a media playlist alone fails it); `level` wants the stream's level within the client's 5.1. Each
  fetch's multivariant playlist is kept beside the cell (`start.m3u8`, `seek.m3u8`).
- Its `colour` check reads the patches of the output and of the source, each decoded to 10-bit
  Y'CbCr the same way with no conversion, and compares them in ΔE ITP (ITU-R BT.2124, through PQ's
  EOTF, or HLG's on its nominal 1000 cd/m² display): every patch within 3, where 1 is about the
  smallest difference a viewer sees and one code of 10-bit PQ luma is 0.8. Ffmpeg 7.1's Quick Sync
  scale, left to convert HDR10 to BT.709's matrix under BT.2020 tags, reads 14 on the saturated
  patches.
- AVPlayer (macOS 27 on the M4) refuses a PQ stream whose variant states no `VIDEO-RANGE`, or
  `SDR` or `HLG` (CoreMedia -12927), and any variant without `BANDWIDTH` (-12642) or `FRAME-RATE`
  (-1002); it plays an HLG stream whatever its variant says, read as the range the variant states.
  `CODECS`, `RESOLUTION`, and `AVERAGE-BANDWIDTH` changed nothing it played.
- Fetched samples (`SAMPLES`: FFmpeg's test suite, which states no licence for them, and Apple's
  HLS example, published for testing players) are downloaded by the runner into
  `~/.cache/lar-verify-media/samples` by SHA-256, checked, copied into the fixture's folder for the
  side's ffmpeg, and never committed. A side without the network marks their rows `SKIPPED`.
- The `progressive` check reads `idet=intl_thres=1.5`. At `idet`'s default threshold, Quick
  Sync's motion-adaptive output, with no combing left, reads 49-62 % interlaced on long spans of
  the Feature Test; at 1.5 it reads 0 % and the source still 52 %.
- VA-API deinterlaces with `deinterlace_vaapi=mode=bob`. Its default, motion-adaptive, gives no
  frame for a run's first on iHD (Arc A380, iHD 25.2 and 26.3) and stamps the rest a frame late,
  so a seek's sound starts before its picture; Quick Sync's `vpp_qsv` deinterlacer has neither.
- The burn-in compare counts pixels that differ from the source frame by more than 40 levels: 1 %
  of the bottom 30 % must change while the subtitle shows (108 s), and almost none above it or
  before it shows (105 s).
- The text compare (`burned-text`) renders a reference a second into each fetch: the side's own
  libass drawing the fixture's track and attached font on the source frame at the output size, as
  the service's CPU row does. In the block's region, the subtitle is where the reference differs
  from the source by more than 40 levels, and what was served is where the output does. The served
  box must lie within 2 pixels of the reference's on every edge, its mean colour within 12 levels
  per channel, the drawn pixels must fill 90 % of their box (the attached block font, where a
  fallback font's letters fill far less), and a ring 3 pixels wide around it must differ by 16
  levels at most, where a doubled or haloed edge shows. A frame with nothing drawn fails as a
  missing stage; one it cannot measure fails with `could not measure`. `text.json` and the
  `output-`, `source-`, and `reference-` PNGs of each fetch's frame are beside the cell.
- It does not judge the glyphs of a real font, or effects that move: the block font's rectangles
  are what make the place and colour measurable. The caption and the rotated word in the fixture
  are there for the eye, in the cell's PNGs.
- The cells start playback sessions as Lucía, which leaves her progress on the Feature Test.
