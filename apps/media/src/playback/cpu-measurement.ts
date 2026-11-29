/**
 * Measures what this machine's CPU sustains (`cpu-capacity.ts`), for the capability service to run
 * after its warmup. Each measured row runs as the service would run it: its chain planned on the CPU
 * (`planVideo`) and rendered as a stream renders it (`renderVideo`), over a made clip of a panning
 * test picture under grain (`pictureOf`); its output goes nowhere. An encoder's cost is then
 * multiplied by its factor (`CLIP_FACTORS`) to stand for the hardest SDR film scene.
 * Each run is timed by ffmpeg's own clock at the lowest CPU priority (`MediaTools.ffmpegTimed`),
 * over the clip's first second and over all three: what the two seconds more cost is a run's
 * marginal cost, with what a run spends however short it is (starting its threads, setting up its
 * buffers, which in one second can outweigh the pictures) taken out. A row's cost per frame is its
 * chain's marginal cost less a baseline's, over those 48 frames: decoding alone for an encoder;
 * for the tone map and the deinterlacer, which cost far less than an encoder and vary with it, the
 * chain's stages before its encoder alone (frames to nothing), from an HDR source less from an SDR
 * one, and from an interlaced source less from a progressive one.
 */
import { availableParallelism, loadavg } from "node:os";

import { Effect, FileSystem, Option, Path, Result } from "effect";

import * as MediaProbe from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as CpuCapacity from "./cpu-capacity.ts";
import { candidateKeys, planVideo, sourceOf, type VideoIntent } from "./video-pipeline.ts";
import { hdrTarget, type OutputTarget, sdrTarget } from "./video-ops.ts";
import { graphArgs, type RenderOptions, renderVideo } from "./video-render.ts";

/** Each made clip's length and rate, and the shorter run's length: 72 and 24 pictures. */
const SECONDS = 3;

const SHORTER = 1;

const RATE = CpuCapacity.PICTURE_RATE;

/** The height every clip but the deinterlacer's is made at, and the tallest measured. */
const TALLEST = CpuCapacity.SOFTWARE_MAX.height;

/** CPU seconds a frame below which a stage's measured cost is taken as nearly nothing. */
const NEARLY_NOTHING = 0.000_01;

/** The pictures a full run reads more than the shorter one, which a marginal cost is over. */
const FRAMES = (SECONDS - SHORTER) * RATE;

/** The clips made: a source's codec, depth, colour, and scan, in the arguments that write it. */
type ClipKind = "sdr" | "sdr10" | "pq" | "interlaced" | "progressive";

const CLIPS: Readonly<
  Record<ClipKind, { readonly file: string; readonly args: ReadonlyArray<string> }>
> = {
  sdr: {
    file: "sdr.mp4",
    args: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"],
  },
  sdr10: {
    file: "sdr10.mkv",
    args: [
      "-vf",
      "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p10le",
      "-x265-params",
      "log-level=error",
    ],
  },
  pq: {
    file: "pq.mkv",
    args: [
      "-vf",
      "setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc",
      "-c:v",
      "libx265",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p10le",
      "-x265-params",
      "log-level=error:hdr10=1:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,1):max-cll=1000,400",
    ],
  },
  interlaced: {
    file: "interlaced.mkv",
    args: ["-vf", "setfield=tff", "-c:v", "mpeg2video", "-flags:v", "+ilme+ildct", "-q:v", "4"],
  },
  progressive: {
    file: "progressive.mkv",
    args: ["-vf", "setfield=prog", "-c:v", "mpeg2video", "-q:v", "4"],
  },
};

/**
 * One measured run: the clip it reads, the target its chain is planned for (none decodes alone),
 * whether the chain's encoder runs or its frames go to nothing, and the output height.
 */
interface Run {
  readonly clip: ClipKind;
  readonly clipHeight: number;
  readonly target: OutputTarget | undefined;
  readonly encodes: boolean;
  readonly height: number;
}

/** The target the filter rows plan their chain for, whose encoder they leave out. */
const H264 = sdrTarget("h264");

/** A row's run at a height, the baseline run its cost is taken from, and what that is multiplied by. */
interface RowRuns {
  readonly run: Run;
  readonly baseline: Run;
  readonly factor: number;
}

/**
 * An encoder's runs: the chain from `clip` to `target` at `height`, less decoding the clip alone,
 * multiplied by the target codec's factor (HEVC Main 10's is libx265's own, as the benchmark has no
 * scene of it).
 */
const encoding = (clip: ClipKind, target: OutputTarget, height: number): RowRuns => ({
  run: { clip, clipHeight: TALLEST, target, encodes: true, height },
  baseline: { clip, clipHeight: TALLEST, target: undefined, encodes: false, height: TALLEST },
  factor: CpuCapacity.CLIP_FACTORS[target.codec],
});

/**
 * What each row measures at a height. The tone map runs after scaling, so its height is the
 * output's; the deinterlacer runs before it, on the source's frames, so its clip is made at the
 * height measured.
 */
const RUNS: Readonly<Record<CpuCapacity.MeasuredRow, (height: number) => RowRuns>> = {
  "encode.cpu.h264": (height) => encoding("sdr", sdrTarget("h264"), height),
  "encode.cpu.hevc": (height) => encoding("sdr", sdrTarget("hevc"), height),
  "encode.cpu.hevc10": (height) => encoding("pq", hdrTarget("hdr10"), height),
  "encode.cpu.av1": (height) => encoding("sdr", sdrTarget("av1"), height),
  "tonemap.cpu": (height) => ({
    run: { clip: "pq", clipHeight: TALLEST, target: H264, encodes: false, height },
    baseline: { clip: "sdr10", clipHeight: TALLEST, target: H264, encodes: false, height },
    factor: 1,
  }),
  "deinterlace.cpu": (height) => ({
    run: { clip: "interlaced", clipHeight: height, target: H264, encodes: false, height },
    baseline: { clip: "progressive", clipHeight: height, target: H264, encodes: false, height },
    factor: 1,
  }),
};

/**
 * The arguments of `run` over the first `seconds` of `clip`: its chain as a stream renders it, with
 * or without its encoder, or decoding alone.
 */
const argsOf = Effect.fnUntraced(function* (run: Run, clip: string, seconds: number) {
  const head = ["-hide_banner", "-nostdin", "-nostats", "-v", "error"];
  const input = ["-t", String(seconds), "-i", clip];
  const tail = ["-an", "-sn", "-dn", "-f", "null", "-"];

  if (run.target === undefined) return Option.some([...head, ...input, "-map", "0:v:0", ...tail]);
  const probe = yield* MediaProbe.probeFile(clip);

  if (probe.video === undefined) return Option.none<ReadonlyArray<string>>();
  const source = sourceOf(probe.video);

  const intent: VideoIntent = {
    targets: [run.target],
    frameRate: RATE,
    bounds: { width: CpuCapacity.pixelsAt(run.height) / run.height, height: run.height },
    cpuEncodeBounds: CpuCapacity.SOFTWARE_MAX,
    maxBitrate: undefined,
    burn: undefined,
  };

  const keys = candidateKeys(source, intent, {
    domains: [],
    verified: new Set(),
    excluded: new Set(),
  });

  const planned = planVideo(source, intent, {
    domains: [],
    verified: new Set(keys.keys()),
    excluded: new Set(),
  });

  if (Result.isFailure(planned)) return Option.none<ReadonlyArray<string>>();

  const options: RenderOptions = {
    input: 0,
    stream: 0,
    trimPicture: undefined,
    trimSubtitle: undefined,
    files: {},
  };

  const rendered = renderVideo(planned.success.pipeline, options);

  return Option.some([
    ...head,
    ...rendered.input,
    ...input,
    ...graphArgs(rendered, options),
    ...(run.encodes ? rendered.output : []),
    ...tail,
  ]);
});

/**
 * Whether the machine is idle enough to measure again: a load average under half the CPUs it may
 * use. A measurement while it is busier still counts, as CPU time barely moves with load, but one
 * kept already is only measured again when the next can only lower it.
 */
export const idle = (cpu: CpuCapacity.CpuIdentity): Effect.Effect<boolean> =>
  Effect.sync(() => (loadavg()[0] ?? 0) < CpuCapacity.effectiveCpus(cpu) / 2);

/** The CPU this process runs on: its model, the CPUs it may use, and its cgroup's quota. */
export const identify = Effect.fn("CpuMeasurement.identify")(function* () {
  const fs = yield* FileSystem.FileSystem;

  const cpuinfo = yield* fs.readFileString("/proc/cpuinfo").pipe(Effect.orElseSucceed(() => ""));

  const quota = yield* fs
    .readFileString("/sys/fs/cgroup/cpu.max")
    .pipe(Effect.orElseSucceed(() => ""));

  return {
    model: /^model name\s*:\s*(.+)$/mu.exec(cpuinfo)?.[1]?.trim() ?? "unknown",
    logicalCpus: availableParallelism(),
    quota: CpuCapacity.quotaOf(quota),
  } satisfies CpuCapacity.CpuIdentity;
});

/**
 * Measures every row on `cpu` with the build named `buildVersion`, each run after `yieldTo`
 * completes (the capability service's wait for no probe to be waited on). A row whose clip or chain
 * cannot run is left out. How many CPUs a run kept busy counts only from runs started while the
 * machine was otherwise idle (a load average under half its CPUs); otherwise a row is taken to keep
 * them all busy, so a busy machine never offers less than an idle one would.
 */
export const measure = Effect.fn("CpuMeasurement.measure")(function* (
  cpu: CpuCapacity.CpuIdentity,
  buildVersion: string,
  yieldTo: Effect.Effect<void>,
) {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-cpu-measurement-" });
  const cpus = CpuCapacity.effectiveCpus(cpu);
  const made = new Map<string, Option.Option<string>>();

  const clipOf = Effect.fnUntraced(function* (kind: ClipKind, height: number) {
    const name = `${String(height)}-${CLIPS[kind].file}`;
    const known = made.get(name);

    if (known !== undefined) return known;
    const file = path.join(folder, name);

    const written = yield* tools
      .ffmpegInBackground([
        "-hide_banner",
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        CpuCapacity.pictureOf(height, SECONDS),
        ...CLIPS[kind].args,
        file,
      ])
      .pipe(
        Effect.as(Option.some(file)),
        Effect.orElseSucceed(() => Option.none<string>()),
      );

    made.set(name, written);

    return written;
  });

  /** Whether any run started while the machine was busy. */
  let busied = false;

  /** One run over `seconds` of its clip: the CPU seconds it used, and how many CPUs it kept busy. */
  const timed = Effect.fnUntraced(function* (run: Run, seconds: number) {
    const clip = yield* clipOf(run.clip, run.clipHeight);

    if (Option.isNone(clip)) return Option.none<{ readonly cpu: number; readonly busy: number }>();

    const args = yield* argsOf(run, clip.value, seconds).pipe(
      Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()),
    );

    if (Option.isNone(args)) return Option.none<{ readonly cpu: number; readonly busy: number }>();
    yield* yieldTo;
    const quiet = (loadavg()[0] ?? 0) < cpus / 2;

    if (!quiet) busied = true;
    const result = yield* tools.ffmpegTimed(args.value).pipe(Effect.option);

    return Option.map(result, (times) => {
      const used = times.user + times.system;

      return { cpu: used, busy: quiet && times.real > 0 ? used / times.real : cpus };
    });
  });

  const marginals = new Map<
    string,
    Option.Option<{ readonly cpu: number; readonly busy: number }>
  >();

  /**
   * What `run` costs for two seconds more of its clip, and how many CPUs its full run kept busy;
   * a run several rows share (the encoders' decoding alone) runs once.
   */
  const marginal = Effect.fnUntraced(function* (run: Run) {
    const name = JSON.stringify(run);
    const known = marginals.get(name);

    if (known !== undefined) return known;
    const [full, shorter] = [yield* timed(run, SECONDS), yield* timed(run, SHORTER)];

    const cost =
      Option.isNone(full) || Option.isNone(shorter)
        ? Option.none<{ readonly cpu: number; readonly busy: number }>()
        : Option.some({ cpu: full.value.cpu - shorter.value.cpu, busy: full.value.busy });

    marginals.set(name, cost);

    return cost;
  });

  const rows: Partial<Record<CpuCapacity.MeasuredRow, CpuCapacity.RowCost>> = {};

  for (const row of CpuCapacity.MeasuredRow.literals) {
    const filter = !row.startsWith("encode.");

    const heights = filter
      ? CpuCapacity.MEASURED_HEIGHTS.slice(0, 1)
      : CpuCapacity.MEASURED_HEIGHTS;

    const perFrame: Array<number> = [];
    let busy = 0;

    for (const height of heights) {
      const { run, baseline, factor } = RUNS[row](height);
      const [measured, base] = [yield* marginal(run), yield* marginal(baseline)];

      if (Option.isNone(measured) || Option.isNone(base)) break;
      // A stage that cost less than two runs differ by is kept as nearly nothing, not as unmeasured.
      perFrame.push(
        (Math.max(measured.value.cpu - base.value.cpu, NEARLY_NOTHING * FRAMES) / FRAMES) * factor,
      );
      busy = Math.max(busy, measured.value.busy);
    }

    const [perFrame1080, measured480] = perFrame;
    const [tall = 1, short = 0] = CpuCapacity.MEASURED_HEIGHTS.map(CpuCapacity.pixelsAt);

    const perFrame480 =
      filter && perFrame1080 !== undefined ? (perFrame1080 * short) / tall : measured480;

    if (perFrame1080 !== undefined && perFrame480 !== undefined) {
      rows[row] = { perFrame1080, perFrame480, parallelism: busy };
    }
  }

  return {
    key: CpuCapacity.keyOf(cpu, buildVersion),
    cpus,
    quiet: !busied,
    rows,
  } satisfies CpuCapacity.Figures;
}, Effect.scoped);
