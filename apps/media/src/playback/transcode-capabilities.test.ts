import { NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import {
  Clock,
  Context,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Logger,
  ManagedRuntime,
  Option,
  Path,
  Record,
  Result,
  Schedule,
} from "effect";
import { TestClock } from "effect/testing";

import { MediaFileId } from "@lar-media/contracts/ids";

import * as MediaTools from "../media/media-tools.ts";
import { type FakeFfmpegBehavior, invocationsOf, writeFakeFfmpeg } from "../testing/fake-ffmpeg.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as Inventory from "./capability-inventory.ts";
import { CLIP_FRAMES, clipFileName, PROBE_CLIPS } from "./probe-clips.ts";
import * as TranscodeCapabilities from "./transcode-capabilities.ts";
import { advance, Diagnosis, fresh, NVENC_ENCODE_ROWS, Recovery } from "./transcode-recovery.ts";
import { planVideo, samePipeline, type VideoIntent, type VideoPipeline } from "./video-pipeline.ts";
import {
  type Burn,
  type CapabilityKey,
  capabilityKey,
  type ClipName,
  hdrTarget,
  ImplId,
  Op,
  PROBE_IMAGE_SUBTITLE,
  sdrTarget,
  type SourceVideo,
} from "./video-ops.ts";
import { transcodingReport } from "./transcode-diagnostics.ts";
import { renderVideo } from "./video-render.ts";
import { HDR10, SDR_BT709 } from "../testing/colours.ts";

const hasFfmpeg = await ffmpegAvailable();

const realFfmpeg = process.env["FFMPEG_PATH"] ?? "ffmpeg";

/** A generated probe clip as the service saves one: its file name and its bytes. */
interface MadeClip {
  readonly name: string;
  readonly bytes: Uint8Array;
}

/**
 * Every generated clip `realFfmpeg` can make, made by the recipes the service follows. One whose
 * encoder this build lacks is left out, which the service finds out for itself.
 */
const makeClips = Effect.gen(function* () {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-probe-clips-" });
  const version = (yield* tools.ffmpeg(["-hide_banner", "-version"])).split("\n")[0]?.trim() ?? "";

  const made = yield* Effect.forEach(
    Record.keys(PROBE_CLIPS),
    (clip) =>
      Effect.gen(function* () {
        const file = path.join(folder, `${clip}.mkv`);

        const ran = yield* tools
          .ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            ...PROBE_CLIPS[clip].args,
            file,
          ])
          .pipe(Effect.result);

        if (Result.isFailure(ran)) return [];
        const bytes = yield* fs.readFile(file);

        return [[clip, { name: clipFileName(clip, version), bytes }] as const];
      }),
    { concurrency: 4 },
  );

  return new Map<ClipName, MadeClip>(made.flat());
}).pipe(Effect.scoped);

const clipTools = ManagedRuntime.make(
  MediaTools.layer.pipe(
    Layer.provide(testConfigLayer({ FFMPEG_PATH: realFfmpeg })),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const madeClips = hasFfmpeg ? await clipTools.runPromise(makeClips) : new Map<ClipName, MadeClip>();

await clipTools.dispose();

const HDR: SourceVideo = {
  codec: "hevc",
  pixelFormat: "yuv420p10le",
  depth: 10,
  colour: HDR10,
  scan: "progressive",
  width: 320,
  height: 240,
};

const JPEG_RANGE: SourceVideo = {
  ...HDR,
  codec: "h264",
  pixelFormat: "yuvj420p",
  depth: 8,
  colour: SDR_BT709,
};

const TONE_MAP_QSV = capabilityKey(ImplId("tonemap.qsv"), "pq");

const DECODE_JPEG_RANGE = capabilityKey(ImplId("decode.qsv"), "h264/yuvj420p");

/** The fused `vpp_qsv` of a Quick Sync chain, named after the decoder's map as the renderer names it. */
const VPP_FAILED = "[Parsed_vpp_qsv_2 @ 0x1] Invalid color_matrix.";

/** H.264 at up to 1080p, the intent every request here asks for. */
const INTENT: VideoIntent = {
  targets: [sdrTarget("h264")],
  frameRate: undefined,
  bounds: { width: 1920, height: 1080 },
  cpuEncodeBounds: { width: 1920, height: 1080 },
  maxBitrate: undefined,
  burn: undefined,
};

const request = (
  source: SourceVideo,
  name = "film",
  file = "/nonexistent/film.mkv",
): TranscodeCapabilities.Request => ({
  scope: Inventory.sourceScope(MediaFileId.make(name), 1, 1, 0),
  path: file,
  stream: 0,
  source,
  intent: INTENT,
  excluded: new Set(),
});

/** Where a test's data lives. */
class Stage extends Context.Service<Stage, { readonly folder: string }>()(
  "@lar-media/server/test/CapabilityStage",
) {}

const stageLayer = Layer.effect(
  Stage,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    return Stage.of({
      folder: yield* fs.makeTempDirectoryScoped({ prefix: "media-capabilities-" }),
    });
  }),
);

/**
 * The capability service over `ffmpeg`, forcing Quick Sync on a render node unless `env` says
 * otherwise; negotiations wait up to `budget` for their probes. Every bound is thirty seconds
 * unless a test asks for a shorter one, so a loaded machine's slower runs decide as an idle one's
 * do; a test of a bound running out states that bound. The service finds the generated clips
 * already saved, and makes only those in `madeHere` itself.
 */
const servicesOf = (
  ffmpeg: string,
  env: Readonly<Record<string, string>> = {},
  probeTimeout = Duration.seconds(30),
  budget = Duration.seconds(30),
  diagnosisBudget = Duration.seconds(30),
  madeHere: ReadonlyArray<ClipName> = [],
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { folder } = yield* Stage;
      const clipFolder = path.join(folder, "data", "transcode-probes");

      yield* fs.makeDirectory(clipFolder, { recursive: true });

      for (const [clip, { name, bytes }] of madeClips) {
        if (!madeHere.includes(clip)) yield* fs.writeFile(path.join(clipFolder, name), bytes);
      }

      return TranscodeCapabilities.layer.pipe(
        Layer.provide(Layer.succeed(TranscodeCapabilities.ProbeTimeout, probeTimeout)),
        Layer.provide(Layer.succeed(TranscodeCapabilities.NegotiationBudget, budget)),
        Layer.provide(Layer.succeed(TranscodeCapabilities.DiagnosisBudget, diagnosisBudget)),
        Layer.provideMerge(MediaTools.layer),
        Layer.provide(
          testConfigLayer({
            FFMPEG_PATH: ffmpeg,
            DATA_DIR: path.join(folder, "data"),
            HARDWARE_ACCELERATION: "qsv",
            QSV_DEVICE: "/dev/dri/renderD128",
            ...env,
          }),
        ),
      );
    }),
  ).pipe(Layer.provideMerge(stageLayer), Layer.provideMerge(NodeServices.layer));

/** `servicesOf` over `ffmpeg`, making the clips in `madeHere` itself. */
const servicesMaking = (ffmpeg: string, madeHere: ReadonlyArray<ClipName>) =>
  servicesOf(ffmpeg, undefined, undefined, undefined, undefined, madeHere);

/**
 * The capability service over a stand-in with `behavior` that logs its runs, making the clips in
 * `madeHere` itself.
 */
const standIn = async (behavior: FakeFfmpegBehavior, madeHere: ReadonlyArray<ClipName> = []) => {
  const ffmpeg = await writeFakeFfmpeg({ ...behavior, logInvocations: true });

  return { ffmpeg, services: servicesMaking(ffmpeg, madeHere) };
};

const statusOf = (key: ReturnType<typeof capabilityKey>, scope?: Inventory.SourceScope) =>
  Effect.gen(function* () {
    const capabilities = yield* TranscodeCapabilities.Service;

    return Inventory.capabilityOf(yield* capabilities.inventory, key, scope).status;
  });

const plannedImpls = (source: SourceVideo, snapshot: Parameters<typeof planVideo>[2]) =>
  Result.map(planVideo(source, INTENT, snapshot), ({ pipeline }) =>
    pipeline.steps.map((step): string => step.impl),
  );

/** How many runs of the stand-in at `ffmpeg` had `token` in their arguments. */
const runsWith = (ffmpeg: string, ...tokens: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;

    const log = yield* fs
      .readFileString(invocationsOf(ffmpeg))
      .pipe(Effect.orElseSucceed(() => ""));

    return log.split("\n").filter((line) => tokens.every((token) => line.includes(token))).length;
  });

/**
 * On the test clock, waits for a run of `ffmpeg` with `tokens` in its arguments, which hangs, then
 * runs the service's ten-second bounds out until `key` has evidence.
 */
const timeOutRun = Effect.fnUntraced(function* (
  capabilities: TranscodeCapabilities.Service["Service"],
  key: CapabilityKey,
  ffmpeg: string,
  ...tokens: ReadonlyArray<string>
) {
  yield* runsWith(ffmpeg, ...tokens).pipe(
    Effect.repeat({ schedule: Schedule.spaced("50 millis"), until: (runs) => runs > 0 }),
    TestClock.withLive,
  );

  while (Inventory.capabilityOf(yield* capabilities.inventory, key).evidence.length === 0) {
    yield* TestClock.adjust("10 seconds");
    yield* TestClock.withLive(Effect.sleep("50 millis"));
  }
});

const pipelineOf = (
  source: SourceVideo,
  snapshot: Parameters<typeof planVideo>[2],
): VideoPipeline => {
  const planned = planVideo(source, INTENT, snapshot);

  if (Result.isFailure(planned)) throw new Error(JSON.stringify(planned.failure));

  return planned.success.pipeline;
};

/** Which step owns each name in a log of `pipeline`'s runs, as the renderer lays a run out. */
const ownersOf = (pipeline: VideoPipeline) =>
  renderVideo(pipeline, {
    input: 0,
    stream: 0,
    trimPicture: undefined,
    trimSubtitle: undefined,
    files: {},
  }).owners;

/** A run of the full Quick Sync chain whose fused `vpp_qsv` failed, as ffmpeg reports it. */
const vppFailed = (pipeline: VideoPipeline): TranscodeCapabilities.FailedRun => ({
  request: request(HDR),
  pipeline,
  owners: ownersOf(pipeline),
  failure: { exitCode: 234, signal: null, stderrTail: VPP_FAILED },
});

/** Writes a one-second VP9 file into the stage, not the way the generated clip is made. */
const vp9File = Effect.gen(function* () {
  const tools = yield* MediaTools.Service;
  const path = yield* Path.Path;
  const file = path.join((yield* Stage).folder, "vp9.mkv");

  yield* tools.ffmpeg([
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=size=320x240:rate=10:duration=1",
    "-c:v",
    "libvpx-vp9",
    "-b:v",
    "0",
    "-crf",
    "50",
    "-pix_fmt",
    "yuv420p",
    file,
  ]);

  return file;
});

/** Writes a one-second H.264 file in full (JPEG) range into the stage. */
const jpegRangeFile = (name: string) =>
  Effect.gen(function* () {
    const tools = yield* MediaTools.Service;
    const path = yield* Path.Path;
    const file = path.join((yield* Stage).folder, `${name}.mkv`);

    yield* tools.ffmpeg([
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=320x240:rate=10:duration=1",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuvj420p",
      file,
    ]);

    return file;
  });

const refusing = await standIn({
  rules: [{ token: "tonemap=1", runs: "probe", stderr: VPP_FAILED }],
});

const hanging = await writeFakeFfmpeg({
  rules: [{ token: "tonemap=1", runs: "probe", hang: true }],
  logInvocations: true,
});

/** VA-API's H.264 decoder refusing a packet, as ffmpeg reports it for the decoder's stream. */
const DECODE_FAILED =
  "[vist#0:0/h264 @ 0x1] [dec:h264 @ 0x2] Error submitting packet to decoder: Input/output error";

/** The first file's decoder probe fails once armed; the second file's never does. */
const sourceOnly = await standIn({
  rules: [
    { token: "arm-first", runs: "any", arm: "first", stderr: "armed" },
    { token: "first.mkv", runs: "probe", armedBy: "first", stderr: DECODE_FAILED },
  ],
});

/**
 * Once armed, Quick Sync's tone map and its 8-bit HEVC decoder fail their probes, and the device
 * no longer opens, as when its driver went away.
 */
const deviceLost = await standIn({
  rules: [
    { token: "arm-outage", runs: "any", arm: "outage", stderr: "armed" },
    { token: "tonemap=1", runs: "probe", armedBy: "outage", stderr: VPP_FAILED },
    { token: "hevc-8-", runs: "probe", armedBy: "outage", stderr: DECODE_FAILED },
    {
      token: "nullsrc=s=64x64",
      runs: "any",
      armedBy: "outage",
      stderr: "Device creation failed: -5.",
    },
  ],
});

/** Tone map probes that end in a way that proves nothing about the tone map. */
const PROVES_NOTHING: ReadonlyArray<readonly [string, FakeFfmpegBehavior]> = [
  ["hung up (SIGHUP)", { rules: [{ token: "tonemap=1", runs: "probe", signal: "SIGHUP" }] }],
  [
    "a wrapper that could not run ffmpeg (127)",
    {
      rules: [
        {
          token: "tonemap=1",
          runs: "probe",
          exitCode: 127,
          stderr: "sh: line 1: /usr/bin/ffmpeg: No such file or directory",
        },
      ],
    },
  ],
  ["a clean exit with no frames", { rules: [{ token: "tonemap=1", runs: "probe", exitCode: 0 }] }],
  [
    "hit NVENC session exhaustion (out of memory)",
    {
      rules: [
        {
          token: "tonemap=1",
          runs: "probe",
          exitCode: 1,
          stderr: "[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: out of memory (10): (no details)",
        },
      ],
    },
  ],
  [
    "could not load CUDA",
    {
      rules: [
        {
          token: "tonemap=1",
          runs: "probe",
          exitCode: 1,
          stderr: "[AVHWDeviceContext @ 0x1] Cannot load libcuda.so.1",
        },
      ],
    },
  ],
];

const provingNothing = await Promise.all(
  PROVES_NOTHING.map(async ([name, behavior]) => [name, await standIn(behavior)] as const),
);

/**
 * What names the Quick Sync HDR10 tone map probe among a stand-in's runs: the PQ clip it reads,
 * saved as `hevc-pq-<digest>.mkv` (`clipFileName`), and Quick Sync's tone map in its filters. The
 * HLG tone map's probe reads another clip, and the 10-bit HEVC encoders' probes read the PQ clip
 * with no tone map.
 */
const TONE_MAP_PROBE = { token: "hevc-pq-", also: "tonemap=1" } as const;

/** How many times `ffmpeg` ran the Quick Sync HDR10 tone map probe. */
const toneMapProbesOf = (ffmpeg: string) =>
  runsWith(ffmpeg, TONE_MAP_PROBE.token, TONE_MAP_PROBE.also);

/** Every Quick Sync HDR10 tone map probe crashes ffmpeg, as a driver that always faults would. */
const crashing = await standIn({
  rules: [{ ...TONE_MAP_PROBE, runs: "probe", signal: "SIGBUS" }],
});

/**
 * The Quick Sync HDR10 tone map probe crashes ffmpeg, passes once, then crashes again: a key that
 * crashes in a share of runs, which one lucky pass must not verify.
 */
const crashingAgain = await standIn({
  rules: [
    { ...TONE_MAP_PROBE, runs: "probe", signal: "SIGBUS", limit: 1 },
    { ...TONE_MAP_PROBE, runs: "probe", limit: 1 },
    { ...TONE_MAP_PROBE, runs: "probe", signal: "SIGBUS", limit: 1 },
  ],
});

/**
 * The Quick Sync HDR10 tone map probe crashes ffmpeg, passes the three runs that verify it again,
 * then crashes once more, when a diagnosis re-probes it.
 */
const crashingInDiagnosis = await standIn({
  rules: [
    { ...TONE_MAP_PROBE, runs: "probe", signal: "SIGBUS", limit: 1 },
    { ...TONE_MAP_PROBE, runs: "probe", limit: 3 },
    { ...TONE_MAP_PROBE, runs: "probe", signal: "SIGBUS" },
  ],
});

/**
 * Making the generated MPEG-2 clip takes a second and a half, longer than the one-second budget
 * the test of it gives a negotiation.
 */
const slowClip = await writeFakeFfmpeg({
  rules: [{ token: "mpeg2-8.", runs: "any", delayMs: 1500 }],
  logInvocations: true,
});

/** No probe ever answers, so nothing a probe proves is known within any negotiation's budget. */
const probesHang = await writeFakeFfmpeg({
  rules: [{ token: "-progress", runs: "probe", hang: true }],
  logInvocations: true,
});

/** The build's first `-version` listing fails, as a transient error would make it; later ones work. */
const listingOnceFailed = await writeFakeFfmpeg({
  rules: [
    {
      token: "-version",
      runs: "any",
      limit: 1,
      stderr: "ffmpeg: error while loading shared libraries: libva.so.2: cannot open shared object",
    },
  ],
  logInvocations: true,
});

const plain = await standIn({});

/** A build whose libplacebo the probes prove, on a GPU's Vulkan device. */
const onGpuVulkan = await standIn({ withPlacebo: true });

/** The same build where ffmpeg's derivation falls back to Mesa's software Vulkan device. */
const onSoftwareVulkan = await standIn({
  withPlacebo: true,
  vulkanDevice: "llvmpipe (LLVM 21.1.8, 256 bits) (software)",
});

const PLACEBO_QSV = capabilityKey(ImplId("tonemap.qsv.placebo"), "pq");

/** A build whose libplacebo probes read back a black picture, as a tone map handing on none would. */
const blankPlacebo = await writeFakeFfmpeg({
  withPlacebo: true,
  blankReadback: "libplacebo=",
  logInvocations: true,
});

/** The codecs the HDR clip and the probes that read it need, and the interlaced clips' MPEG-2. */
const CLIP_CODECS = ["h264", "hevc", "mpeg2video"];

/** Making the HDR clips fails, as a build or a disk that cannot write them would. */
const clipNotMade = await writeFakeFfmpeg({
  codecs: CLIP_CODECS,
  rules: [{ token: "hevc-pq.", runs: "any", exitCode: 1, stderr: "Unknown encoder 'libx265'" }],
});

/** Making the HDR clips exits cleanly but writes none of their pictures. */
const clipShort = await writeFakeFfmpeg({
  codecs: CLIP_CODECS,
  rules: [{ token: "hevc-pq.", runs: "any", exitCode: 0 }],
});

/** The clips the services here could not use, as they logged them: clip, code, and detail. */
const unusableClips: Array<readonly [string, string, string]> = [];

const clipLogs = Logger.layer(
  [
    Logger.map(Logger.formatStructured, (record) => {
      if (record.message !== "TranscodeCapabilities.clip_unusable") return;
      const { clip, code, detail } = record.annotations;

      unusableClips.push([String(clip), String(code), String(detail)]);
    }),
  ],
  { mergeWithExisting: true },
);

/** A refusal a service logged: its annotations. */
interface LoggedRefusal {
  readonly key: string;
  readonly on: string;
  readonly reason: string;
  readonly detail: string;
}

/** The refusals the services here log. */
const refusals: Array<LoggedRefusal> = [];

const refusalLogs = Logger.layer(
  [
    Logger.map(Logger.formatStructured, (record) => {
      if (record.message !== "TranscodeCapabilities.refused") return;
      const { key, on, reason, detail } = record.annotations;

      refusals.push({
        key: String(key),
        on: String(on),
        reason: String(reason),
        detail: String(detail),
      });
    }),
  ],
  { mergeWithExisting: true },
);

/** The Vulkan device check's run: the only one that opens Vulkan on a 16x16 null picture. */
const DEVICE_CHECK = "nullsrc=size=16x16:duration=0.1";

/**
 * Builds whose Vulkan device check names no GPU, each with the code the report gives the key and
 * the detail the evidence keeps: a device of each type that is not a GPU's, no device named, a
 * check that fails before naming one, one that fails after naming a software one, and one that
 * never ends. Every run has ten seconds of the test clock, which only the check that never ends
 * uses, and a negotiation waits ninety for them.
 */
const NOT_GPU_VULKAN = await Promise.all(
  (
    [
      [
        "a virtual device",
        { vulkanDevice: "Virtio-GPU Venus (Intel(R) Arc(tm)) (virtual)" },
        "vulkan-not-gpu",
        "Vulkan opened Virtio-GPU Venus (Intel(R) Arc(tm)), a virtual device",
      ],
      [
        "a device of unknown type",
        { vulkanDevice: "Mystery GPU (unknown)" },
        "vulkan-not-gpu",
        "Vulkan opened Mystery GPU, an unknown device",
      ],
      [
        "no device named",
        { vulkanDevice: null },
        "vulkan-missing",
        "ffmpeg named no Vulkan device",
      ],
      [
        "a check that fails",
        {
          vulkanDevice: null,
          rules: [{ token: DEVICE_CHECK, runs: "any", stderr: "Device creation failed: -19." }],
        },
        "vulkan-missing",
        "the Vulkan device check failed: Device creation failed: -19.",
      ],
      [
        "a check that fails on a software device",
        {
          vulkanDevice: "llvmpipe (LLVM 19.1.7, 256 bits) (software)",
          rules: [{ token: DEVICE_CHECK, runs: "any", stderr: "Failed to map frames: -38." }],
        },
        "vulkan-not-gpu",
        "Vulkan opened llvmpipe (LLVM 19.1.7, 256 bits), a software device",
      ],
      [
        "a check that never ends",
        { rules: [{ token: DEVICE_CHECK, runs: "any", hang: true }] },
        "vulkan-missing",
        "the Vulkan device check failed: timed out after 10 seconds",
      ],
    ] as const satisfies ReadonlyArray<
      readonly [string, FakeFfmpegBehavior, Inventory.VulkanRefusal, string]
    >
  ).map(async ([name, behavior, code, detail]) => {
    const ffmpeg = await writeFakeFfmpeg({ withPlacebo: true, logInvocations: true, ...behavior });

    return {
      name,
      code,
      detail,
      ffmpeg,
      hangs: name === "a check that never ends",
      services: servicesOf(ffmpeg, {}, Duration.seconds(10), Duration.seconds(90)),
    };
  }),
);

/** The device check opens the device and names its driver as `line` does, then exits 0. */
const namingDriver = (line: string) =>
  standIn({
    rules: [{ token: "nullsrc=s=64x64", runs: "any", stderr: line, exitCode: 0 }],
  });

/** Debian's iHD 25.2.3 prints an empty build note after its version. */
const emptyBuildNote = await namingDriver(
  "[AVHWDeviceContext @ 0x1] VAAPI driver: Intel iHD driver for Intel(R) Gen Graphics - 25.2.3 ().",
);

const buildNote = await namingDriver(
  "[AVHWDeviceContext @ 0x1] VAAPI driver: Intel iHD driver for Intel(R) Gen Graphics - 25.2.3 (1.2).",
);

/** This build cannot make the generated VP9 clip, as one without that encoder setting couldn't. */
const clipless = await standIn(
  {
    codecs: ["h264", "hevc", "vp9"],
    rules: [
      {
        token: "libvpx-vp9 -deadline realtime",
        runs: "any",
        stderr: "Unknown encoder 'libvpx-vp9'",
      },
    ],
  },
  ["vp9-8", "vp9-10"],
);

/** Quick Sync's overlay runs but reads back a black picture, as one that ignores alpha draws. */
const blankOverlay = await standIn({ blankReadback: "overlay_qsv" });

const SDR: SourceVideo = { ...JPEG_RANGE, pixelFormat: "yuv420p" };

/** A request for `SDR` with `burn` drawn in. */
const burning = (burn: Burn): TranscodeCapabilities.Request => ({
  ...request(SDR, "burning"),
  intent: { ...INTENT, burn },
});

const IMAGE = Op.BurnImage({ subtitle: PROBE_IMAGE_SUBTITLE });

const TEXT = Op.BurnText({
  subtitle: { codec: "ass", style: "styled", storage: { width: 320, height: 240 } },
});

const live = { excludeTestServices: true, timeout: "60 seconds" } as const;

/** A build whose x265 library encodes 8 bits only, as libx265's help lists. */
const eightBitX265 = await standIn({ libx265EightBitOnly: true });

/** The build as it is, libx265's help listing its 10-bit layouts. */
const asBuilt = await standIn({});

/** HDR10 kept as HEVC Main 10, else SDR HEVC, for a device that plays only HEVC. */
const keepingHdr: TranscodeCapabilities.Request = {
  ...request(HDR, "keeping"),
  intent: { ...INTENT, targets: [hdrTarget("hdr10"), sdrTarget("hevc")] },
};

const CPU_HDR10 = capabilityKey(ImplId("encode.cpu.hevc"), "10/crf/pq");

const CPU_HEVC = capabilityKey(ImplId("encode.cpu.hevc"), "8/crf");

describe.skipIf(!hasFfmpeg)("TranscodeCapabilities", () => {
  layer(
    refusing.services,
    live,
  )((it) => {
    it.effect(
      "verifies what the device runs, refuses what its probes reject, and plans around it",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const snapshot = yield* capabilities.resolve(request(HDR));

          assert.strictEqual(yield* statusOf(TONE_MAP_QSV), "unsupported");
          assert.strictEqual(
            yield* statusOf(capabilityKey(ImplId("encode.qsv.h264"), "8/cbr")),
            "verified",
          );
          assert.strictEqual(yield* capabilities.hardwareEncoder, "qsv");
          assert.deepStrictEqual(
            plannedImpls(HDR, snapshot),
            Result.succeed([
              "decode.qsv",
              "scale.qsv",
              "move.qsv>cpu",
              "tonemap.cpu",
              "move.cpu>qsv",
              "encode.qsv.h264",
            ]),
          );
        }),
      60_000,
    );
  });

  layer(
    onGpuVulkan.services,
    live,
  )((it) => {
    it.effect(
      "proves libplacebo on the Vulkan device ffmpeg opens when it is a GPU's",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const snapshot = yield* capabilities.resolve(request(HDR));

          assert.strictEqual(yield* statusOf(PLACEBO_QSV), "verified");
          assert.include(Result.getOrThrow(plannedImpls(HDR, snapshot)), "tonemap.qsv.placebo");
        }),
      60_000,
    );
  });

  layer(
    onSoftwareVulkan.services,
    live,
  )((it) => {
    it.effect(
      "refuses libplacebo when ffmpeg opens a software Vulkan device, and maps with Quick Sync's own",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const snapshot = yield* capabilities.resolve(request(HDR));

          const [evidence] = Inventory.capabilityOf(
            yield* capabilities.inventory,
            PLACEBO_QSV,
          ).evidence;

          assert.strictEqual(yield* statusOf(PLACEBO_QSV), "unsupported");
          assert.deepInclude(evidence, {
            _tag: "Probe",
            outcome: "rejected",
            detail: "Vulkan opened llvmpipe (LLVM 21.1.8, 256 bits), a software device",
          });
          assert.include(Result.getOrThrow(plannedImpls(HDR, snapshot)), "tonemap.qsv");
          assert.notInclude(Result.getOrThrow(plannedImpls(HDR, snapshot)), "tonemap.qsv.placebo");
          assert.strictEqual(
            yield* runsWith(onSoftwareVulkan.ffmpeg, "libplacebo="),
            0,
            "no probe of the chain itself ran",
          );
        }),
      60_000,
    );
  });

  layer(NodeServices.layer, { timeout: "60 seconds" })((it) => {
    it.effect(
      "refuses libplacebo by a code of its own when ffmpeg's Vulkan device is missing and when it is not a GPU's",
      () =>
        Effect.gen(function* () {
          for (const { name, code, detail, ffmpeg, hangs, services } of NOT_GPU_VULKAN) {
            yield* Effect.gen(function* () {
              const capabilities = Context.get(
                yield* Layer.build(services),
                TranscodeCapabilities.Service,
              );

              const resolving = yield* Effect.forkChild(capabilities.resolve(request(HDR)));

              if (hangs) yield* timeOutRun(capabilities, PLACEBO_QSV, ffmpeg, DEVICE_CHECK);

              const snapshot = yield* Fiber.join(resolving);
              const known = yield* capabilities.inventory;
              const [evidence] = Inventory.capabilityOf(known, PLACEBO_QSV).evidence;

              const shown = transcodingReport(
                known,
                yield* Clock.currentTimeMillis,
              ).capabilities.find((capability) => capability.key === PLACEBO_QSV);

              assert.deepInclude(shown, { status: "unsupported", reason: code }, name);
              assert.deepInclude(evidence, { outcome: "rejected", detail, vulkan: code }, name);
              assert.notInclude(
                Result.getOrThrow(plannedImpls(HDR, snapshot)),
                "tonemap.qsv.placebo",
                name,
              );
            }).pipe(Effect.scoped);
          }
        }),
      240_000,
    );
  });

  for (const [code, ffmpeg, as] of [
    ["clip-not-made", clipNotMade, "could not be made"],
    ["clip-short", clipShort, "decoded short and was dropped"],
  ] as const) {
    layer(
      servicesMaking(ffmpeg, ["hevc-pq"]).pipe(Layer.provideMerge(clipLogs)),
      live,
    )((it) => {
      it.effect(
        `leaves \`${code}\` on each key a probe on a clip that ${as} would prove, and logs it`,
        () =>
          Effect.gen(function* () {
            const capabilities = yield* TranscodeCapabilities.Service;

            const warm = yield* capabilities.inventory.pipe(
              Effect.repeat({
                schedule: Schedule.spaced("200 millis"),
                until: (inventory) =>
                  Inventory.capabilityOf(inventory, TONE_MAP_QSV).evidence.length > 0,
              }),
            );

            assert.isFalse(
              Inventory.probeable(
                warm,
                TONE_MAP_QSV,
                yield* Clock.currentTimeMillis,
                undefined,
                "demand",
              ),
            );
            yield* capabilities.resolve(request(HDR));
            const known = yield* capabilities.inventory;
            const at = yield* Clock.currentTimeMillis;

            const coded = transcodingReport(known, at).capabilities.filter(
              (capability) => capability.reason === code,
            );

            const outcomes = [...known.capabilities.values()].flatMap((capability) => {
              const [latest] = capability.evidence;

              return coded.some(({ key }) => key === capability.key) &&
                latest !== undefined &&
                Inventory.Evidence.$is("Probe")(latest)
                ? [latest.outcome]
                : [];
            });

            // The HDR clip's keys stay unknown, saying why; the service logged the clip it dropped.
            assert.isNotEmpty(coded);
            assert.deepStrictEqual(
              [...new Set(coded.map((capability) => capability.status))],
              ["unknown"],
            );
            assert.deepStrictEqual([...new Set(outcomes)], ["inconclusive"]);
            assert.deepStrictEqual(
              [
                ...new Set(
                  unusableClips.flatMap(([clip, logged]) => (logged === code ? [clip] : [])),
                ),
              ],
              ["hevc-pq"],
            );
          }),
        // At a tenth of a CPU under the sandbox, 50 s.
        240_000,
      );
    });
  }

  layer(
    servicesOf(blankPlacebo).pipe(Layer.provideMerge(refusalLogs)),
    live,
  )((it) => {
    it.effect(
      "logs a refused probe once a start, with its key, its clip, and what it read",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;

          yield* capabilities.resolve(request(HDR));
          yield* capabilities.resolve(request(HDR, "another"));

          const logged = refusals.filter((refusal) => refusal.key === PLACEBO_QSV);
          const [refused] = logged;
          const version = (yield* (yield* MediaTools.Service).ffmpeg(["-version"])).split("\n")[0];

          assert.strictEqual(yield* statusOf(PLACEBO_QSV), "unsupported");
          assert.strictEqual(logged.length, 1);
          assert.strictEqual(refused?.on, clipFileName("hevc-pq", version?.trim() ?? ""));
          assert.strictEqual(refused?.reason, "refused");
          assert.include(refused?.detail ?? "", "read 0,0,0");
        }),
      60_000,
    );
  });

  // The service bounds each of its runs by this one timeout: the device check, the clip's frame
  // count, and the prerequisite probes as much as the hanging one. It runs on the test clock, which
  // stands still until the tone map's probe has started, so only that probe, which never ends,
  // reaches it.
  layer(servicesOf(hanging, {}, Duration.seconds(10)), { timeout: "60 seconds" })((it) => {
    it.effect(
      "leaves a key unknown when its probe times out, and plans without it",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const resolving = yield* Effect.forkChild(capabilities.resolve(request(HDR)));

          yield* timeOutRun(
            capabilities,
            TONE_MAP_QSV,
            hanging,
            TONE_MAP_PROBE.token,
            TONE_MAP_PROBE.also,
          );

          const snapshot = yield* Fiber.join(resolving);
          const known = Inventory.capabilityOf(yield* capabilities.inventory, TONE_MAP_QSV);

          assert.strictEqual(known.status, "unknown");
          assert.deepStrictEqual(
            known.evidence.map((evidence) =>
              Inventory.Evidence.$is("Probe")(evidence) ? evidence.outcome : "build",
            ),
            ["inconclusive"],
          );
          assert.isFalse(snapshot.verified.has(TONE_MAP_QSV));
          assert.isTrue(Result.isSuccess(planVideo(HDR, INTENT, snapshot)));
        }),
      240_000,
    );
  });

  layer(
    sourceOnly.services,
    live,
  )((it) => {
    it.effect(
      "keeps a failure reproduced only on one file to that file: a healthy file of the same variant keeps GPU decode",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const tools = yield* MediaTools.Service;
          const first = request(JPEG_RANGE, "first", yield* jpegRangeFile("first"));
          const second = request(JPEG_RANGE, "second", yield* jpegRangeFile("second"));
          const snapshot = yield* capabilities.resolve(first);

          assert.isTrue(snapshot.verified.has(DECODE_JPEG_RANGE));
          assert.strictEqual(yield* statusOf(DECODE_JPEG_RANGE), "unknown");
          assert.strictEqual(yield* statusOf(DECODE_JPEG_RANGE, second.scope), "unknown");

          // No generated clip has this layout, so the diagnosis re-probes the first file itself.
          yield* tools.ffmpeg(["arm-first"]).pipe(Effect.ignore);
          const pipeline = pipelineOf(JPEG_RANGE, snapshot);

          const diagnosis = yield* capabilities.diagnose({
            request: first,
            pipeline,
            owners: ownersOf(pipeline),
            failure: { exitCode: 69, signal: null, stderrTail: DECODE_FAILED },
          });

          assert.deepStrictEqual(diagnosis, Diagnosis.Source({ impls: [ImplId("decode.qsv")] }));

          const shared = Inventory.capabilityOf(yield* capabilities.inventory, DECODE_JPEG_RANGE);

          assert.strictEqual(shared.status, "unknown");
          assert.isTrue(Option.isNone(shared.quarantine), "nothing shared is set aside");

          const healthy = yield* capabilities.resolve(second);

          assert.strictEqual(
            plannedImpls(JPEG_RANGE, healthy)
              .pipe(Result.getOrElse(() => []))
              .at(0),
            "decode.qsv",
            "the healthy file still decodes on the GPU",
          );
          assert.strictEqual(yield* statusOf(DECODE_JPEG_RANGE, second.scope), "verified");

          const failing = yield* capabilities.resolve(first);

          assert.isTrue(failing.excluded.has(ImplId("decode.qsv")));
          assert.notInclude(
            plannedImpls(JPEG_RANGE, failing).pipe(
              Result.getOrElse((): ReadonlyArray<string> => []),
            ),
            "decode.qsv",
          );
        }),
      60_000,
    );
  });

  layer(
    deviceLost.services,
    live,
  )((it) => {
    it.effect(
      "opens the device again after two of its keys are quarantined within a minute, and forgets it when it no longer opens",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const tools = yield* MediaTools.Service;
          const warm = yield* capabilities.resolve(request(HDR));
          const pipeline = pipelineOf(HDR, warm);
          const sdr: SourceVideo = { ...HDR, pixelFormat: "yuv420p", depth: 8, colour: SDR_BT709 };
          const sdrPipeline = pipelineOf(sdr, yield* capabilities.resolve(request(sdr)));
          const identified = (yield* capabilities.inventory).devices.get("qsv");

          assert.strictEqual(identified?.opened, true);
          assert.strictEqual(pipeline.steps[0]?.impl, ImplId("decode.qsv"));
          assert.strictEqual(sdrPipeline.steps[0]?.impl, ImplId("decode.qsv"));
          yield* tools.ffmpeg(["arm-outage"]).pipe(Effect.ignore);

          // One quarantine on the device opens nothing.
          assert.deepStrictEqual(
            yield* capabilities.diagnose(vppFailed(pipeline)),
            Diagnosis.Capability({ keys: [TONE_MAP_QSV], impls: [ImplId("tonemap.qsv")] }),
          );
          assert.strictEqual((yield* capabilities.inventory).devices.get("qsv"), identified);

          const decoderFailed = yield* capabilities.diagnose({
            request: request(sdr),
            pipeline: sdrPipeline,
            owners: ownersOf(sdrPipeline),
            failure: {
              exitCode: 69,
              signal: null,
              stderrTail: DECODE_FAILED.replaceAll("h264", "hevc"),
            },
          });

          assert.isTrue(Diagnosis.$is("Capability")(decoderFailed));

          // The second opens the device again, which fails: its keys are forgotten.
          const reopened = yield* capabilities.inventory.pipe(
            Effect.map((known) => known.devices.get("qsv")),
            Effect.filterOrFail((device) => device !== identified),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 100 }),
            Effect.orDie,
          );

          assert.strictEqual(reopened?.opened, false);
          assert.strictEqual(
            yield* statusOf(capabilityKey(ImplId("encode.qsv.h264"), "8/cbr")),
            "unknown",
          );

          const after = yield* capabilities.resolve(request(HDR));

          assert.deepStrictEqual(after.domains, []);
          assert.deepStrictEqual(
            plannedImpls(HDR, after),
            Result.succeed(["decode.cpu", "scale.cpu", "tonemap.cpu", "encode.cpu.h264"]),
          );
        }),
      60_000,
    );
  });

  for (const [name, provingNothingOf] of provingNothing) {
    layer(
      provingNothingOf.services,
      live,
    )((it) => {
      it.effect(
        `leaves a key unknown, with a backoff, after a probe ${name}`,
        () =>
          Effect.gen(function* () {
            const capabilities = yield* TranscodeCapabilities.Service;
            const snapshot = yield* capabilities.resolve(request(HDR));
            const known = Inventory.capabilityOf(yield* capabilities.inventory, TONE_MAP_QSV);

            assert.strictEqual(known.status, "unknown");
            assert.isTrue(Option.isNone(known.quarantine));
            assert.deepStrictEqual(
              known.evidence.map((evidence) =>
                Inventory.Evidence.$is("Probe")(evidence) ? evidence.outcome : "build",
              ),
              ["inconclusive"],
            );
            assert.isAbove(known.retryAt, 0);
            assert.isFalse(snapshot.verified.has(TONE_MAP_QSV));
          }),
        60_000,
      );
    });
  }

  layer(crashing.services, { timeout: "60 seconds" })((it) => {
    it.effect(
      "sets a key whose probe crashes ffmpeg aside for 15 minutes, then 2 hours, then until a restart, probing it again after each",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;

          const strikes = Effect.map(capabilities.inventory, (known) =>
            Option.map(
              Inventory.capabilityOf(known, TONE_MAP_QSV).quarantine,
              ({ strikes: struck, until }) => [struck, until === "restart"] as const,
            ),
          );

          const first = yield* capabilities.resolve(request(HDR));
          const known = Inventory.capabilityOf(yield* capabilities.inventory, TONE_MAP_QSV);

          assert.strictEqual(known.status, "unknown", "a crash refuses nothing");
          assert.deepStrictEqual(
            known.evidence.map((evidence) =>
              Inventory.Evidence.$is("Probe")(evidence) ? evidence.outcome : "build",
            ),
            ["crashed"],
          );
          assert.deepStrictEqual(yield* strikes, Option.some([1, false] as const));
          assert.isFalse(first.verified.has(TONE_MAP_QSV));
          assert.include(
            plannedImpls(HDR, first).pipe(Result.getOrElse((): ReadonlyArray<string> => [])),
            "tonemap.cpu",
          );
          // Each probe of the tone map, and no other run that reads its clip.
          const toneMapRuns = toneMapProbesOf(crashing.ffmpeg);
          const probes = yield* toneMapRuns;

          // Within the quarantine nothing probes it; once it ends, the next negotiation does.
          yield* TestClock.adjust(Duration.minutes(14));
          yield* capabilities.resolve(request(HDR));
          assert.strictEqual(yield* toneMapRuns, probes);

          yield* TestClock.adjust(Duration.minutes(1));
          yield* capabilities.resolve(request(HDR));
          assert.strictEqual(yield* toneMapRuns, probes + 1);
          assert.deepStrictEqual(yield* strikes, Option.some([2, false] as const));

          yield* TestClock.adjust(Duration.hours(2));
          yield* capabilities.resolve(request(HDR));
          assert.strictEqual(yield* toneMapRuns, probes + 2);
          assert.deepStrictEqual(yield* strikes, Option.some([3, true] as const));

          // A path that always crashes stays out until the server restarts.
          yield* TestClock.adjust(Duration.days(7));
          const last = yield* capabilities.resolve(request(HDR));

          assert.strictEqual(yield* toneMapRuns, probes + 2);
          assert.isFalse(last.verified.has(TONE_MAP_QSV));
        }),
      60_000,
    );
  });

  layer(crashingAgain.services, { timeout: "60 seconds" })((it) => {
    it.effect(
      "keeps a key that crashed set aside when one of its clean runs after the quarantine crashes",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;

          yield* capabilities.resolve(request(HDR));
          yield* TestClock.adjust(Duration.minutes(15));
          const later = yield* capabilities.resolve(request(HDR));
          const known = Inventory.capabilityOf(yield* capabilities.inventory, TONE_MAP_QSV);

          assert.isFalse(later.verified.has(TONE_MAP_QSV), "one lucky pass verifies nothing");
          assert.strictEqual(known.status, "unknown");
          assert.deepStrictEqual(
            Option.map(known.quarantine, (quarantine) => quarantine.strikes),
            Option.some(2),
          );
        }),
      60_000,
    );
  });

  layer(crashingInDiagnosis.services, { timeout: "60 seconds" })((it) => {
    it.effect(
      "gives a key its second strike, two hours, when a diagnosis's probe of it crashes",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;

          yield* capabilities.resolve(request(HDR));
          yield* TestClock.adjust(Duration.minutes(15));
          const verified = yield* capabilities.resolve(request(HDR));

          assert.isTrue(verified.verified.has(TONE_MAP_QSV));
          const diagnosis = yield* capabilities.diagnose(vppFailed(pipelineOf(HDR, verified)));

          assert.deepStrictEqual(
            diagnosis,
            Diagnosis.Capability({ keys: [TONE_MAP_QSV], impls: [ImplId("tonemap.qsv")] }),
          );
          const known = Inventory.capabilityOf(yield* capabilities.inventory, TONE_MAP_QSV);

          assert.deepStrictEqual(
            Option.map(known.quarantine, ({ strikes, until, since }) => [
              strikes,
              until === "restart" ? until : until - since,
            ]),
            Option.some([2, Duration.toMillis(Duration.hours(2))]),
          );
          assert.deepInclude(known.evidence[0], { _tag: "Probe", outcome: "crashed" });
        }),
      60_000,
    );
  });

  layer(
    servicesOf(probesHang, {}, Duration.seconds(15), Duration.seconds(3)),
    live,
  )((it) => {
    it.effect(
      "plans an interlaced source on the CPU at a cold service's first negotiation, with no probe answered",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;

          const interlaced: SourceVideo = {
            ...JPEG_RANGE,
            codec: "mpeg2video",
            pixelFormat: "yuv420p",
            scan: "interlaced",
          };

          // The listing has a wait of its own, so the budget is timed from its answer.
          yield* capabilities.inventory.pipe(
            Effect.filterOrFail(
              (known) => Option.isSome(known.build),
              () => "the build's listing has not answered yet",
            ),
            Effect.retry({ schedule: Schedule.spaced("100 millis"), times: 400 }),
            Effect.orDie,
          );

          const started = yield* Clock.currentTimeMillis;
          const snapshot = yield* capabilities.resolve(request(interlaced));
          const answered = (yield* Clock.currentTimeMillis) - started;

          // The listing proves every CPU row, its deinterlacer included, so no probe is waited on.
          assert.deepStrictEqual(
            plannedImpls(interlaced, snapshot).pipe(Result.getOrElse(() => [])),
            ["decode.cpu", "deinterlace.cpu", "scale.cpu", "encode.cpu.h264"],
          );
          assert.isFalse(snapshot.verified.has(capabilityKey(ImplId("deinterlace.qsv"), "8")));
          assert.isAtMost(
            answered,
            10_000,
            "the 3-second budget with room for a loaded machine, short of a hung probe's 15 seconds",
          );
        }),
      60_000,
    );
  });

  layer(
    // Probes may take as long as they need on a busy machine: what is under test is what happens
    // after the negotiation's one-second budget runs out, short of the clip's second and a half.
    servicesOf(slowClip, {}, Duration.seconds(30), Duration.seconds(1), undefined, ["mpeg2-8"]),
    live,
  )((it) => {
    it.effect(
      "keeps making a probe clip after the negotiation that asked for it stops waiting",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const mpeg2: SourceVideo = { ...JPEG_RANGE, codec: "mpeg2video", pixelFormat: "yuv420p" };
          const key = capabilityKey(ImplId("decode.qsv"), "mpeg2video/yuv420p");
          const first = yield* capabilities.resolve(request(mpeg2));

          assert.isFalse(first.verified.has(key), "the clip was not ready within the budget");
          assert.strictEqual(
            plannedImpls(mpeg2, first)
              .pipe(Result.getOrElse(() => []))
              .at(0),
            "decode.cpu",
          );

          // The clip is finished in the background, and a player that asks again finds the key
          // probed on it. A clip left pending by the first negotiation never gets that far, and one
          // dropped with it is made twice. Each ask waits up to the one-second budget, so this
          // allows a slow machine two minutes.
          const later = yield* capabilities.resolve(request(mpeg2)).pipe(
            Effect.filterOrFail((snapshot) => snapshot.verified.has(key)),
            Effect.retry({ schedule: Schedule.spaced("200 millis"), times: 100 }),
            Effect.orDie,
          );

          assert.isTrue(later.verified.has(key));
          assert.strictEqual(
            plannedImpls(mpeg2, later)
              .pipe(Result.getOrElse(() => []))
              .at(0),
            "decode.qsv",
          );
          assert.strictEqual(yield* runsWith(slowClip, "mpeg2-8."), 1);
        }),
      150_000,
    );
  });

  layer(
    servicesOf(listingOnceFailed, { HARDWARE_ACCELERATION: "none" }),
    live,
  )((it) => {
    it.effect(
      "reads the build's listings again after one failed, and never refuses the CPU for it",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const sdr: SourceVideo = { ...JPEG_RANGE, pixelFormat: "yuv420p" };
          const encodeCpu = capabilityKey(ImplId("encode.cpu.h264"), "8/crf");

          // The first need may meet the failed listing; the next reads it again.
          yield* capabilities.current(request(sdr));
          assert.notStrictEqual(yield* statusOf(encodeCpu), "unsupported");
          const snapshot = yield* capabilities.current(request(sdr));

          assert.isTrue(Option.isSome((yield* capabilities.inventory).build));
          assert.deepStrictEqual(
            plannedImpls(sdr, snapshot),
            Result.succeed(["decode.cpu", "scale.cpu", "encode.cpu.h264"]),
          );
          assert.strictEqual(yield* runsWith(listingOnceFailed, "-version"), 2);
        }),
      60_000,
    );
  });

  layer(
    plain.services,
    live,
  )((it) => {
    it.effect(
      "keeps a file on its GPU rows after a crash nothing reproduces",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const asked = request(HDR);
          const warm = yield* capabilities.resolve(asked);
          const pipeline = pipelineOf(HDR, warm);
          const gpuRows = pipeline.steps.map((step) => step.impl);

          assert.deepStrictEqual(gpuRows, [
            ImplId("decode.qsv"),
            ImplId("scale.qsv"),
            ImplId("tonemap.qsv"),
            ImplId("encode.qsv.h264"),
          ]);

          // A SIGBUS no probe reproduces: no verdict, and nothing kept from the file.
          const crashed = yield* capabilities.diagnose({
            ...vppFailed(pipeline),
            failure: { exitCode: null, signal: "SIGBUS", stderrTail: VPP_FAILED },
          });

          assert.deepStrictEqual(crashed, Diagnosis.Undecided({ impls: gpuRows }));
          assert.isUndefined((yield* capabilities.inventory).exclusions.get(asked.scope));
          assert.isTrue(
            samePipeline(pipelineOf(HDR, yield* capabilities.resolve(asked)), pipeline),
            "the file's next stream keeps its GPU chain",
          );
        }),
      60_000,
    );
  });

  layer(
    plain.services,
    live,
  )((it) => {
    it.effect(
      "keeps a file off every GPU row for a day after a refusal that names no part its probes run past",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const asked = request(HDR);
          const pipeline = pipelineOf(HDR, yield* capabilities.resolve(asked));
          const gpuRows = pipeline.steps.map((step) => step.impl);

          // ffmpeg exits by its own decision, its last line naming a filter instance this run does
          // not have, after an audio warning: no part named, and no crash.
          const refused = yield* capabilities.diagnose({
            ...vppFailed(pipeline),
            failure: {
              exitCode: 234,
              signal: null,
              stderrTail: [
                "[aist#0:1/ac3 @ 0x1] [dec:ac3 @ 0x2] Error submitting packet to decoder: Invalid data found when processing input",
                "[Parsed_vpp_qsv_9 @ 0x3] Invalid color_matrix.",
              ].join("\n"),
            },
          });

          assert.deepStrictEqual(refused, Diagnosis.Source({ impls: gpuRows }));
          const next = yield* capabilities.resolve(asked);

          assert.deepStrictEqual(
            gpuRows.filter((impl) => next.excluded.has(impl)),
            gpuRows,
          );
          assert.deepStrictEqual(
            plannedImpls(HDR, next),
            Result.succeed(["decode.cpu", "scale.cpu", "tonemap.cpu", "encode.cpu.h264"]),
          );
          assert.isFalse(
            (yield* capabilities.resolve(request(HDR, "other"))).excluded.has(ImplId("decode.qsv")),
            "another file keeps its GPU rows",
          );
        }),
      60_000,
    );
  });

  layer(
    plain.services,
    live,
  )((it) => {
    it.effect(
      "blames the disk, not the decoder, for a full disk after a decode error the run recovered from",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const sdr: SourceVideo = { ...JPEG_RANGE, codec: "hevc", pixelFormat: "yuv420p" };
          const warm = yield* capabilities.resolve(request(sdr));
          const pipeline = pipelineOf(sdr, warm);

          assert.strictEqual(pipeline.steps[0]?.impl, ImplId("decode.qsv"));

          const diagnosis = yield* capabilities.diagnose({
            request: request(sdr),
            pipeline,
            owners: ownersOf(pipeline),
            failure: {
              exitCode: 1,
              signal: null,
              stderrTail: [
                "[hevc @ 0x1] Could not find ref with POC 12",
                "[out#0/hls @ 0x2] Error writing trailer: No space left on device",
              ].join("\n"),
            },
          });

          assert.deepStrictEqual(diagnosis, Diagnosis.NotVideo({ reason: "disk" }));

          const next = yield* capabilities.resolve(request(sdr));

          assert.isTrue(
            samePipeline(pipelineOf(sdr, next), pipeline),
            "the next play keeps its chain",
          );
        }),
      60_000,
    );
  });

  for (const [domain, device] of [
    ["qsv", { QSV_DEVICE: "/dev/dri/no-such-render-node" }],
    ["nvenc", { CUDA_DEVICE: "2147483647" }],
  ] as const) {
    layer(
      servicesOf(realFfmpeg, { HARDWARE_ACCELERATION: domain, ...device }),
      live,
    )((it) => {
      it.effect(
        `falls back to software when ${domain} cannot open ${Object.values(device).join()}`,
        () =>
          Effect.gen(function* () {
            const capabilities = yield* TranscodeCapabilities.Service;
            const snapshot = yield* capabilities.resolve(request(HDR));
            const identity = (yield* capabilities.inventory).devices.get(domain);

            assert.strictEqual(identity?.opened, false);
            assert.deepStrictEqual(snapshot.domains, []);
            assert.isUndefined(yield* capabilities.hardwareEncoder);
            assert.deepStrictEqual(
              plannedImpls(HDR, snapshot),
              Result.succeed(["decode.cpu", "scale.cpu", "tonemap.cpu", "encode.cpu.h264"]),
            );
          }),
        60_000,
      );
    });
  }

  for (const [named, standInOf, driver] of [
    [
      "drops an empty build note",
      emptyBuildNote,
      "Intel iHD driver for Intel(R) Gen Graphics - 25.2.3",
    ],
    ["keeps a build note", buildNote, "Intel iHD driver for Intel(R) Gen Graphics - 25.2.3 (1.2)"],
  ] as const) {
    layer(
      standInOf.services,
      live,
    )((it) => {
      it.effect(
        `records the userspace driver the device check names, and ${named}`,
        () =>
          Effect.gen(function* () {
            const capabilities = yield* TranscodeCapabilities.Service;

            yield* capabilities.resolve(request(HDR));
            const device = (yield* capabilities.inventory).devices.get("qsv");

            assert.strictEqual(device?.opened, true);
            assert.strictEqual(device?.userDriver, driver);
          }),
        60_000,
      );
    });
  }

  layer(
    clipless.services,
    live,
  )((it) => {
    it.effect(
      "proves a decoder on the real source when this build cannot make its generated clip",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const vp9: SourceVideo = { ...JPEG_RANGE, codec: "vp9", pixelFormat: "yuv420p" };
          const asked = request(vp9, "vp9", yield* vp9File);
          const key = capabilityKey(ImplId("decode.qsv"), "vp9/yuv420p");

          yield* capabilities.inventory.pipe(
            Effect.repeat({
              schedule: Schedule.spaced("200 millis"),
              until: (inventory) => Inventory.capabilityOf(inventory, key).evidence.length > 0,
            }),
          );

          const snapshot = yield* capabilities.resolve(asked);

          assert.isTrue(snapshot.verified.has(key));
          assert.strictEqual(yield* statusOf(key), "unknown");
          assert.strictEqual(yield* statusOf(key, asked.scope), "verified");
        }),
      60_000,
    );
  });

  describe("subtitle rows", () => {
    layer(
      plain.services,
      live,
    )((it) => {
      it.effect(
        "verifies an overlay and libass by the pictures their probes read back",
        () =>
          Effect.gen(function* () {
            const capabilities = yield* TranscodeCapabilities.Service;
            const image = yield* capabilities.resolve(burning(IMAGE));

            assert.strictEqual(
              yield* statusOf(capabilityKey(ImplId("burn-image.qsv"), "bitmap/nv12")),
              "verified",
            );
            assert.deepStrictEqual(
              Result.map(planVideo(SDR, burning(IMAGE).intent, image), ({ pipeline }) =>
                pipeline.steps.map((step): string => step.impl),
              ),
              Result.succeed(["decode.qsv", "scale.qsv", "burn-image.qsv", "encode.qsv.h264"]),
            );

            yield* capabilities.resolve(burning(TEXT));

            assert.strictEqual(
              yield* statusOf(capabilityKey(ImplId("burn-text.cpu"), "ass")),
              "verified",
            );
          }),
        60_000,
      );
    });

    layer(
      blankOverlay.services,
      live,
    )((it) => {
      it.effect(
        "refuses an overlay whose picture shows no subtitle drawn as it must be, and plans around it",
        () =>
          Effect.gen(function* () {
            const capabilities = yield* TranscodeCapabilities.Service;
            const snapshot = yield* capabilities.resolve(burning(IMAGE));
            const key = capabilityKey(ImplId("burn-image.qsv"), "bitmap/nv12");
            const known = Inventory.capabilityOf(yield* capabilities.inventory, key);
            const [evidence] = known.evidence;

            assert.strictEqual(known.status, "unsupported");
            assert.isTrue(
              evidence !== undefined &&
                Inventory.Evidence.$is("Probe")(evidence) &&
                evidence.outcome === "rejected",
            );
            assert.deepStrictEqual(
              Result.map(planVideo(SDR, burning(IMAGE).intent, snapshot), ({ pipeline }) =>
                pipeline.steps.map((step): string => step.impl),
              ),
              Result.succeed([
                "decode.qsv",
                "scale.qsv",
                "move.qsv>cpu",
                "burn-image.cpu",
                "move.cpu>qsv",
                "encode.qsv.h264",
              ]),
            );
          }),
        60_000,
      );
    });
  });

  // CPU-only servers, so only the build listing settles the keys.
  for (const [build, ffmpeg, keeps] of [
    ["lists 10-bit layouts", asBuilt.ffmpeg, true],
    ["lists 8-bit layouts alone", eightBitX265.ffmpeg, false],
  ] as const) {
    layer(
      servicesOf(ffmpeg, { HARDWARE_ACCELERATION: "none" }),
      live,
    )((it) => {
      it.effect(
        `settles the CPU's 10-bit HEVC key from libx265's help, which ${build}`,
        () =>
          Effect.gen(function* () {
            const capabilities = yield* TranscodeCapabilities.Service;
            const resolved = yield* capabilities.resolve(keepingHdr);

            assert.strictEqual(resolved.verified.has(CPU_HDR10), keeps);
            assert.isTrue(resolved.verified.has(CPU_HEVC), "SDR HEVC stays, whatever the depth");
            assert.strictEqual(yield* statusOf(CPU_HDR10), keeps ? "verified" : "unsupported");
          }),
        60_000,
      );
    });
  }
});

const nvencFailed = (stderrHead: string, stderr = stderrHead) =>
  new MediaTools.MediaToolFailed({
    tool: "ffmpeg",
    exitCode: 1,
    signal: null,
    stderr,
    stderrHead,
    cause: null,
  });

describe("TranscodeCapabilities NVENC session exhaustion", () => {
  const NVENC_H264 = capabilityKey(ImplId("encode.nvenc.h264"), "8/vbr");
  const NVENC_HEVC_HDR10 = capabilityKey(ImplId("encode.nvenc.hevc"), "10/vbr/pq");

  const NVENC_CODECS = [
    "Codecs:",
    " DEV.LS h264                 H.264 (decoders: h264 h264_cuvid) (encoders: libx264 h264_nvenc)",
    " DEV.LS hevc                 HEVC (decoders: hevc hevc_cuvid) (encoders: libx265 hevc_nvenc)",
    " DEV.LS av1                  AV1 (decoders: av1 av1_cuvid) (encoders: libsvtav1 av1_nvenc)",
  ].join("\n");

  const NVENC_FILTERS = [
    "Filters:",
    " ... scale             V->V       scale",
    " ... scale_cuda        V->V       scale_cuda",
    " ... hwupload          V->V       hwupload",
    " ... hwupload_cuda     V->V       hwupload_cuda",
    " ... hwdownload        V->V       hwdownload",
    " ... format            V->V       format",
    " ... setparams         V->V       setparams",
    " ... sidedata          V->V       sidedata",
    " ... zscale            V->V       zscale",
    " ... tonemap           V->V       tonemap",
  ].join("\n");

  const NVENC_HWACCELS = "Hardware acceleration methods:\ncuda\n";

  const makeNvencLayer = (
    onProbe: (args: ReadonlyArray<string>) => Effect.Effect<string, MediaTools.MediaToolFailed>,
  ) =>
    Layer.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { folder } = yield* Stage;

        const LISTING_OUTPUT: ReadonlyArray<readonly [string, string]> = [
          ["-version", "ffmpeg version 9.0.2-test\n"],
          ["-codecs", NVENC_CODECS],
          ["-filters", NVENC_FILTERS],
          ["-hwaccels", NVENC_HWACCELS],
          ["filter=libplacebo", ""],
          [
            "encoder=libx265",
            "Encoder libx265:\n    Supported pixel formats: yuv420p yuv420p10le\n",
          ],
        ];

        const runTool = (args: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const listed = LISTING_OUTPUT.find(([flag]) => args.includes(flag));

            if (listed !== undefined) return listed[1];

            if (args.includes("-progress")) return yield* onProbe(args);

            const target = args.at(-1);

            if (target !== undefined && target.endsWith(".mkv")) {
              yield* fs.writeFileString(target, "clip").pipe(Effect.orDie);
            }

            return "";
          });

        const toolsLayer = Layer.succeed(
          MediaTools.Service,
          MediaTools.Service.of({
            ffprobe: () => Effect.succeed(`${String(CLIP_FRAMES)}\n`),
            ffprobeUntil: () => Effect.succeed(""),
            ffmpeg: (args) => runTool(args),
            ffmpegInBackground: (args) => runTool(args),
            ffmpegLog: () => Effect.succeed(""),
            startFfmpeg: () => Effect.die("unused"),
            startFfmpegPiped: () => Effect.die("unused"),
          }),
        );

        return TranscodeCapabilities.layer.pipe(
          Layer.provide(Layer.succeed(TranscodeCapabilities.ProbeTimeout, Duration.seconds(5))),
          Layer.provide(
            Layer.succeed(TranscodeCapabilities.NegotiationBudget, Duration.seconds(5)),
          ),
          Layer.provide(Layer.succeed(TranscodeCapabilities.DiagnosisBudget, Duration.seconds(5))),
          Layer.provideMerge(toolsLayer),
          Layer.provide(
            testConfigLayer({
              DATA_DIR: path.join(folder, "data"),
              HARDWARE_ACCELERATION: "nvenc",
              CUDA_DEVICE: "0",
            }),
          ),
        );
      }),
    ).pipe(Layer.provideMerge(stageLayer), Layer.provideMerge(NodeServices.layer));

  layer(
    makeNvencLayer((args) => {
      if (args.includes("h264_nvenc")) {
        return Effect.fail(
          nvencFailed(
            "[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: out of memory (10): (no details)",
          ),
        );
      }

      if (args.includes("hevc_nvenc")) {
        return Effect.fail(
          nvencFailed(
            "[hevc_nvenc @ 0x1] verbose header line",
            "[hevc_nvenc @ 0x1] OpenEncodeSessionEx failed: incompatible client key (21): (no details)",
          ),
        );
      }

      return Effect.succeed("frame=5\nprogress=end\n");
    }),
    live,
  )((it) => {
    it.effect(
      "never marks NVENC encoders unsupported or quarantined when probes hit session exhaustion",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;

          yield* capabilities.resolve(request(SDR, "sdr"));
          yield* capabilities.resolve(keepingHdr);

          const known = yield* capabilities.inventory;

          for (const key of [NVENC_H264, NVENC_HEVC_HDR10]) {
            const cap = Inventory.capabilityOf(known, key);

            assert.strictEqual(cap.status, "unknown", `${key} stays unknown`);
            assert.isTrue(Option.isNone(cap.quarantine), `${key} is never quarantined`);
            assert.isAbove(cap.retryAt, 0, `${key} backs off before retry`);
            assert.deepStrictEqual(
              cap.evidence.map((entry) =>
                Inventory.Evidence.$is("Probe")(entry) ? entry.outcome : "build",
              ),
              ["inconclusive"],
              key,
            );
          }
        }),
    );
  });

  const probeCalls = { count: 0, exhaustH264: false };

  layer(
    makeNvencLayer((args) => {
      probeCalls.count += 1;

      if (probeCalls.exhaustH264 && args.includes("h264_nvenc")) {
        return Effect.fail(
          nvencFailed(
            "[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: out of memory (10): (no details)",
          ),
        );
      }

      return Effect.succeed("frame=5\nprogress=end\n");
    }),
    live,
  )((it) => {
    it.effect(
      "diagnoses runtime NVENC session exhaustion without quarantining or excluding the file, and spills off all NVENC encoders even on HDR",
      () =>
        Effect.gen(function* () {
          const capabilities = yield* TranscodeCapabilities.Service;
          const sdrAsked = request(SDR, "nvenc-sdr");
          const sdrSnapshot = yield* capabilities.resolve(sdrAsked);
          const hdrSnapshot = yield* capabilities.resolve(keepingHdr);

          const sdrPipeline = pipelineOf(SDR, sdrSnapshot);
          const hdrPlanned = planVideo(HDR, keepingHdr.intent, hdrSnapshot);

          if (Result.isFailure(hdrPlanned)) throw new Error(JSON.stringify(hdrPlanned.failure));
          const hdrPipeline = hdrPlanned.success.pipeline;

          assert.strictEqual(sdrPipeline.steps.at(-1)?.impl, ImplId("encode.nvenc.h264"));
          assert.strictEqual(hdrPipeline.steps.at(-1)?.impl, ImplId("encode.nvenc.hevc"));

          const probesBefore = probeCalls.count;

          const sdrDiagnosis = yield* capabilities.diagnose({
            request: sdrAsked,
            pipeline: sdrPipeline,
            owners: ownersOf(sdrPipeline),
            failure: {
              exitCode: 1,
              signal: null,
              stderrHead:
                "[h264_nvenc @ 0x1] OpenEncodeSessionEx failed: out of memory (10): (no details)",
              stderrTail:
                "[vost#0:0/h264_nvenc @ 0x2] [enc:h264_nvenc @ 0x1] Error while opening encoder",
            },
          });

          const hdrDiagnosis = yield* capabilities.diagnose({
            request: keepingHdr,
            pipeline: hdrPipeline,
            owners: ownersOf(hdrPipeline),
            failure: {
              exitCode: 1,
              signal: null,
              stderrTail:
                "[hevc_nvenc @ 0x1] OpenEncodeSessionEx failed: incompatible client key (21): (no details)\n[vost#0:0/hevc_nvenc @ 0x2] [enc:hevc_nvenc @ 0x1] Error while opening encoder",
            },
          });

          assert.strictEqual(
            probeCalls.count,
            probesBefore,
            "transient NVENC exhaustion runs no re-probes",
          );
          assert.deepStrictEqual(sdrDiagnosis, Diagnosis.Capacity({ impls: NVENC_ENCODE_ROWS }));
          assert.deepStrictEqual(hdrDiagnosis, Diagnosis.Capacity({ impls: NVENC_ENCODE_ROWS }));

          const afterRuntime = yield* capabilities.inventory;

          assert.strictEqual(Inventory.capabilityOf(afterRuntime, NVENC_H264).status, "verified");
          assert.isTrue(Option.isNone(Inventory.capabilityOf(afterRuntime, NVENC_H264).quarantine));
          assert.strictEqual(
            Inventory.capabilityOf(afterRuntime, NVENC_HEVC_HDR10).status,
            "verified",
          );
          assert.isTrue(
            Option.isNone(Inventory.capabilityOf(afterRuntime, NVENC_HEVC_HDR10).quarantine),
          );
          assert.isUndefined(afterRuntime.exclusions.get(sdrAsked.scope));
          assert.isUndefined(afterRuntime.exclusions.get(keepingHdr.scope));

          const hdrRecovery = advance(fresh, hdrDiagnosis, hdrPipeline);

          assert.isTrue(Recovery.$is("Replan")(hdrRecovery));

          if (Recovery.$is("Replan")(hdrRecovery)) {
            assert.deepStrictEqual([...hdrRecovery.state.excluded], NVENC_ENCODE_ROWS);
            assert.isEmpty([...hdrRecovery.state.setAside]);
          }

          // When an unrelated failure triggers a re-probe that then hits NVENC session exhaustion,
          // the capability still stays verified and unquarantined.
          probeCalls.exhaustH264 = true;

          const reprobeDiagnosis = yield* capabilities.diagnose({
            request: sdrAsked,
            pipeline: sdrPipeline,
            owners: ownersOf(sdrPipeline),
            failure: {
              exitCode: 1,
              signal: null,
              stderrTail: "[h264_nvenc @ 0x1] Generic encoder error",
            },
          });

          assert.deepStrictEqual(
            reprobeDiagnosis,
            Diagnosis.Undecided({ impls: [ImplId("encode.nvenc.h264")] }),
          );

          const afterReprobe = yield* capabilities.inventory;

          assert.strictEqual(Inventory.capabilityOf(afterReprobe, NVENC_H264).status, "verified");
          assert.isTrue(Option.isNone(Inventory.capabilityOf(afterReprobe, NVENC_H264).quarantine));
          assert.isUndefined(afterReprobe.exclusions.get(sdrAsked.scope));
        }),
    );
  });
});
