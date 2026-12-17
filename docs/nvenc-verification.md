# NVIDIA transcoding on an RTX 3090

The test host has a GeForce RTX 3090 (PCI `10de:2204 rev a1`), NVIDIA driver 620.73.04,
CUDA 13.5 and FFmpeg 9.0.2 with CUDA LLVM, NVENC and libplacebo. Lar uses the same
operation table for probes and playback. These results describe this host. Other cards and
FFmpeg builds get their own inventory.

## Reproduce the device tests

Set `FFMPEG_PATH` and `FFPROBE_PATH` to matching binaries. The opt-in RTX 3090 suite
checks the model, driver, PCI identity and specific supported and rejected formats.
Use an idle GPU. Run from the repository root.

```sh
export FFMPEG_PATH="$(command -v ffmpeg)" FFPROBE_PATH="$(command -v ffprobe)"
export CUDA_DEVICE=0 LAR_RTX_3090=1
pnpm exec vitest run --no-file-parallelism --silent=false \
  apps/media/src/playback/{transcode-capabilities.device,deinterlace,hdr-keep,forced-keyframes}.test.ts
```

The [device suite](../apps/media/src/playback/transcode-capabilities.device.test.ts)
prints the probe evidence and the stages of each chain that produced frames.

| Stage          | Observed result                                                                                                                           |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| NVDEC          | H.264 and MPEG-2 at 8 bits, HEVC, VP9 and AV1 at 8 and 10 bits                                                                            |
| Rejected input | H.264 10-bit. CPU decode with CUDA scaling and NVENC passed. Masking CUDA scaling also exercised software scaling and NVENC.              |
| CUDA filters   | bwdif and yadif at both depths, Lanczos 8→8, 10→10 and 10→8, bitmap overlay with picture readback                                         |
| CUDA transfers | NV12 and P010 uploads and downloads                                                                                                       |
| BT.2390        | PQ and HLG passed `picture-bt2390` through GPU transfers and through CPU staging                                                          |
| NVENC          | H.264 and HEVC 8-bit SDR, HEVC Main 10 HDR10 and HLG. AV1 encoding failed with “Provided device doesn't support required NVENC features”. |

[Seek tests](../apps/media/src/playback/deinterlace.test.ts) compare the first picture timestamp
after a seek with the planned segment start and inspect IDR NAL units at segment cuts.
[HDR tests](../apps/media/src/playback/hdr-keep.test.ts) check the encoded HEVC configuration
against the advertised `hvc1` string and check the retained colour and metadata.

## 4K tone mapping

`vulkan=vk@cu` opened on this host. Direct `hwmap` failed with `Failed to map frame: -38`
for both PQ and HLG. The selected path transfers frames between CUDA and Vulkan allocations
on the GPU. It avoids a round trip through host memory but **does copy frames**.
FFmpeg's verbose log reported transfers in both directions.

The HDR10 source is the 3840×2160 HEVC edition of Sol Levante. For Profile 5, the
[hardware matrix](../.agents/skills/verify-media/scripts/hardware-matrix.mjs) identifies
Apple's `dv5.mp4` sample by SHA-256. This input is 1080p, upscaled to 4K with the RPU
retained. The measurements cover 4K processing of that upscaled source.

```sh
ffmpeg -i dv5.mp4 -frames:v 480 -an -vf scale=3840:2160 -c:v libx265 \
  -preset ultrafast -dolbyvision 1 -crf 16 -maxrate 30M -bufsize 30M \
  -x265-params 'log-level=error:pools=8' -tag:v hvc1 -strict unofficial dv5-profile5.mp4
export LAR_NVENC_HDR10=/path/to/4k-hdr10.mkv LAR_NVENC_DV5="$PWD/dv5-profile5.mp4"
pnpm test transcode-capabilities.device.test.ts -t 'NVIDIA throughput' --silent=false
```

Each run starts a fresh FFmpeg process and muxes 480 frames of 3840×2160 H.264 SDR at
a 20 Mb/s cap. The timer includes process startup and muxing. The test probes the finished
MP4 separately for dimensions, codec, BT.709 transfer, SDR and frame count. One warmup per
input precedes five alternating runs. These measurements used explicit `nvenc` on ordinal 0.
The repeatable test uses automatic selection. With a full GPU UUID and other jobs running
on the host, both outputs passed the same checks.

| Input                  | Frames per second, in run order | Median |
| ---------------------- | ------------------------------- | ------ |
| HDR10                  | 77.3, 77.1, 77.5, 77.4, 77.4    | 77.4   |
| Dolby Vision Profile 5 | 77.4, 78.5, 74.9, 78.3, 79.1    | 78.3   |

The separate automatic selection run ranged from 45.4 to 77.8 fps for HDR10 and 60.2 to
71.2 fps for Profile 5. Workload and device selection both varied between runs.

During a separate Profile 5 run, 43 samples from `nvidia-smi` included startup and shutdown.
Excluding the first five and last four samples, median NVENC utilization was 100%.
At 12 seconds, the raw NV12 frame from the GPU transfer path matched CPU-staged libplacebo
byte for byte. Both hashes started with `c276b5173b602690`. Disabling `apply_dolbyvision`
changed the SHA-256 prefix to `ac0878bcf211857f`.

## Concurrent sessions

With twelve test encoders suspended by `SIGSTOP` after emitting frames, the next
`h264_nvenc` process failed with `OpenEncodeSessionEx failed: incompatible client key (21)`.
Killing and reaping one suspended process let its replacement encode. Lar has no fixed
assumption about this count. [Slot tests](../apps/media/src/playback/encoder-slots.test.ts)
check preemption and reaping. [Recovery tests](../apps/media/src/playback/transcode-capabilities.test.ts)
check both driver errors and verify that session pressure leaves shared capabilities intact.

## Deployment checks

With FFmpeg 9.0.2, the complete device suite passed under the NixOS service's system-call
filter, including HDR10 tone mapping followed by bitmap overlay and H.264 encoding.
This check uses a systemd user unit and does not enforce the system service's device allowlist.

The module's pinned FFmpeg 9.0.1 with libplacebo 7.360.1 passed CUDA decode, scale,
deinterlace, bitmap overlay and NVENC probes. It failed the strict tone-map check.
Even a standalone `-vf libplacebo` failed to initialize outside the sandbox on this host.
Select a working build through `services.lar.ffmpegPackage` and check the probe report.

Docker Compose accepted the NVIDIA override. The locally cached Lar image's Debian FFmpeg
7.1.5 lists all three NVENC encoders, CUDA filters and libplacebo. The Docker daemon reported
`no known GPU vendor found` on a GPU launch, so container playback remains unverified.
