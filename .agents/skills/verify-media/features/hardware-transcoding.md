# Hardware transcoding

When a device can't play a file as it is, the media service converts its video (decode,
deinterlace, scale, HDR to SDR or kept as HDR, subtitle burn-in, and H.264, HEVC, or AV1 encode) on
the CPU or on an Intel GPU through Quick Sync (`qsv`) or VA-API (`vaapi`). The hardware matrix plays
one fixture per stage on each path through the service's own negotiation and records which stage
works where; `transcode-bench` measures how well and how fast each encoder does it.

## Sub-features

Each stage is a column of the grid, measured by these rows (`ROWS` in
`scripts/hardware-matrix.mjs`, whose fixtures and checks say what each row plays and judges;
`--rows` takes the ids):

- `decode`: `decode`, and `hybrid-cpu-decode` (`qsv` and `vaapi` only), which decodes 10-bit H.264
  on the CPU and scales and encodes on the GPU.
- `deinterlace`: `deinterlace`.
- `scale`: `scale`, `scale-variable-rate`, `scale-bt601`, `scale-bt2020`, `scale-full-range`.
- `hdr-to-sdr`: `hdr-to-sdr`, `hdr-to-sdr-patches`, `hdr-to-sdr-hlg`, and the Dolby Vision rows
  `hdr-to-sdr-dv81`, `hdr-to-sdr-dv84`, `hdr-to-sdr-dv7`, `hdr-to-sdr-dv5`. A GPU path maps with
  libplacebo where `PLACEBO_THROUGHPUT` in `apps/media/src/playback/video-ops-intel.ts` says it
  keeps up, else with Intel's own tone map; the CPU refuses Dolby Vision 5
  (`dolby-vision-not-convertible`).
- `keep-hdr`, for a device on an HDR screen: `keep-hdr`, `keep-hdr-hlg`, `keep-hdr-dv81`,
  `keep-hdr-dv84`, `keep-hdr-av1`.
- `subtitle-burn-in`: `subtitle-burn-in` (a DVD image track), `subtitle-burn-in-pgs`, and
  `subtitle-burn-in-text` (styled ASS, drawn by libass on the CPU on every path).
- `encode-h264`, `encode-hevc`, `encode-av1`: one row each.

## How to get to it (user POV)

- The web and iOS players: play a title the device can't play as it is. The web player's `Stream
  info` names the mode (`Transcode`) and where each stage ran (`Stages`).
- Terminal: `lar movies stream <title> [--version N] [--max-height N] [--burn-subtitle e3]` prints
  the negotiated mode, the stages (`stages: Decode · QSV, Subtitle · CPU → QSV, Encode · QSV`), the
  subtitle tracks with the one burned in marked, and any change of the chain.
  `lar admin server status` prints the ffmpeg build, the devices, and every capability with its
  status, evidence, and quarantine.
- The owner: `HARDWARE_ACCELERATION` (`auto`, `none`, `qsv`, `vaapi`) with
  `deploy/compose/compose.qsv.yaml` or `compose.vaapi.yaml`, which pass `/dev/dri` through, or the
  NixOS module's setting. `/api/health` reports the encoder in use as `hardwareAcceleration`; the
  admin Server page shows the GPU and how many capabilities are verified, unsupported, and
  quarantined.

## Driving it with verify-media

Preconditions:

- A side up with setup: `$S up --no-seed` is enough, since the matrix plays as Lucía. `qsv` and
  `vaapi` need a render node on the host (`/dev/dri/renderD*`).
- No other heavy job on the host: the grid restarts the side's container for each path and
  transcodes about two minutes in all (16 cores, Arc A380), plus a minute the first time to scan
  the generated fixtures.

- **Run the grid.** `$S hardware-matrix [--side S] [--paths qsv,vaapi] [--rows encode-hevc,scale]`
  switches the side to each path in turn, measures its rows, prints
  `captures/verify/<run>/hardware-matrix/grid.md`, and leaves the side on the last path; cells it
  skips keep their last result. `--grid-only` rewrites the grid from the cells on disk.
- **Before and after for a PR.** Rebase onto main first, then run one side at a time:
  `$S up --no-seed`, `$S hardware-matrix`, `$S down --side after`, `$S up --side before --no-seed`,
  `$S hardware-matrix --side before`, `$S down`. A fix shows its cells going from `NOT-BUILT` or
  `FAIL` to `PASS` under `grid.md`'s `What changed on the after side`, and no other cell changing.
- **Read the grid.** `VERDICTS` in `scripts/hardware-matrix.mjs` defines each verdict, and only
  `PASS` counts. A cell's evidence line names the check that decided it, and its folder
  (`<side>/<path>/<row>/`) holds `cell.json` and the files its checks read.
- **Check Apple playback.** A `PASS` reads the bytes with ffmpeg alone, so run `$S apple-check`
  over the same cells. `$S apple-check --playlist URL` plays an HDR stream in AVPlayer on the Mac,
  with a URL from `lar movies stream <title> --client hdr --max-height 1080`.
- **Measure speed and quality.** `$S transcode-bench` needs no side. Run it alone on a quiet host:
  it holds the GPU and every CPU core for about 20 minutes on 16 cores, and nothing stops a run
  beside another heavy job. Before and after: `$S transcode-bench --source origin/main --label
  before`, then `$S transcode-bench --label after` from the change's checkout, then
  `$S transcode-bench compare before after`. The headers of `scripts/transcode-bench-run.mjs` and
  `scripts/transcode-bench.mjs` say what a run measures and when `compare` refuses.
- **Proof.** Put `grid.md`'s tables and `apple-check`'s lines in the PR's Verification section, and
  the evidence lines or the whole `grid.md` in a PR comment. Keep `start.mp4` and `seek.mp4` out of
  the PR: they are the demo films' frames, a few MB each.
- **What the software encoders cost** (the service's chains at 1080 lines on a Ryzen 9 5950X): CPU
  seconds a frame of the encode alone, less decoding, on the `fast` scene (the `hdr` scene for
  HDR10) as it is and made 1080 lines tall, then one encode's frames a second over a 12 s scene on
  all 32 threads and on four cores held by `AllowedCPUs=0-3` (x265 escapes `taskset`). An easy
  scene costs about half a hard one, and fewer threads cost less a frame (x265 on four cores, half
  as much as on 32), so the figures are this machine's.

  | encoder | 9.0.2 CPU-s/frame | 7.1.5 CPU-s/frame | 9.0.2 fps, 32 / 4 | 7.1.5 fps, 32 / 4 |
  | --- | --- | --- | --- | --- |
  | x264 | 0.050 to 0.070 | 0.051 to 0.062 | 163 / 92 | 154 / 91 |
  | x265 | 0.132 to 0.138 | 0.117 to 0.134 | 129 / 46 | 130 / 47 |
  | x265 Main 10, HDR10 | 0.202 (1080 lines) to 0.277 (818) | 0.193 to 0.283 | 104 / 42 | 99 / 42 |
  | SVT-AV1 | 0.039 to 0.044 | 0.065 to 0.066 | 105 / 72 | 64 / 46 |

## Gotchas

- Switching paths restarts the side's container, Convex inside it included: the browser host and
  CLI sessions carry on, but an open page reconnects.
- `/api/health` reads `none` until the service's probes finish, and when the device can't encode:
  the cells, not the health line, say whether the GPU did the work.
- `picture-time` cannot place a picture that barely changes (a still, or a small marker moving on a
  still background) and does not judge tone (an output crushed to one gray, or a shape fainter than
  a spread of 10 over black, passes); a variable-rate source's last picture lasting past the fetch's
  end reads `could not measure`. `audio-start` takes packet durations across a gap and an Opus frame
  for 20 ms; the rows negotiate AAC from sources with no gap.
- `burned-text` does not judge a real font's glyphs or moving effects: the block font makes place
  and colour measurable, and the fixture's caption and rotated word are for the eye, in the cell's
  PNGs.
- `apple-check` on AV1 needs a Mac that decodes it (M3 or later, A17 Pro or later on iPhone); the
  M4 here does.
- After changing the colour patches or the fixtures' encode, remake `REFERENCES` as
  `scripts/colour-patches.mjs`'s header says.
- The cells start playback sessions as Lucía, which leaves her progress on the Feature Test.
