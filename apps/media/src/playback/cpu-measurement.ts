/**
 * Measures what this machine's CPU sustains (`cpu-capacity.ts`), for the capability service to run
 * after its warmup. Each encoder runs as the service would run it: its chain planned on the CPU
 * (`planVideo`) and rendered as a stream renders it (`renderVideo`), over a made clip of a panning
 * test picture under grain (`pictureOf`) that a written-out probe describes (`CLIP_STREAMS`), so
 * every argument the measurement runs, and with them what figures are keyed by (`recipe`), is known
 * before a clip is made; its output goes nowhere. An encoder's cost is then multiplied by its
 * factor (`ROW_FACTORS`) to stand for real film.
 * Each run is timed by ffmpeg's own clock at the lowest CPU priority (`MediaTools.ffmpegTimed`),
 * over the clip's first second and over all three: what the two seconds more cost is a run's
 * marginal cost, with what a run spends however short it is (starting its threads, setting up its
 * buffers, which in one second can outweigh the pictures) taken out. A row's cost per frame is its
 * chain's marginal cost less decoding the clip alone, over those 48 frames.
 * A measurement is quiet when, during each of its runs, other processes kept less than a tenth of
 * the machine busy: the kernel's count of the machine's busy CPU time (`MachineCpuTimes`) less the
 * run's own. Only quiet figures are kept (`transcode-capabilities.ts`).
 */
import { availableParallelism } from "node:os";

import { Context, Duration, Effect, FileSystem, Option, Path, Result } from "effect";

import type { VideoStream } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as CpuCapacity from "./cpu-capacity.ts";
import { candidateKeys, planVideo, sourceOf, type VideoIntent } from "./video-pipeline.ts";
import { hdrTarget, type OutputTarget, sdrTarget } from "./video-ops.ts";
import { graphArgs, type RenderOptions, renderVideo } from "./video-render.ts";

/** Each made clip's length and rate, and the shorter run's length: 72 and 24 pictures. */
const SECONDS = 3;

const SHORTER = 1;

const RATE = CpuCapacity.PICTURE_RATE;

/** The height every clip is made at, and the tallest measured. */
const TALLEST = CpuCapacity.SOFTWARE_MAX.height;

/** The pictures a full run reads more than the shorter one, which a marginal cost is over. */
const FRAMES = (SECONDS - SHORTER) * RATE;

/** How long one run, or making one clip, may take, at the lowest priority, before it fails. */
const RUN_LIMIT = Duration.minutes(3);

/**
 * The share of the machine's CPU time other processes may have kept busy during each run of a
 * quiet measurement.
 */
const QUIET_SHARE = 0.1;

/** The clips made: an SDR source and an HDR10 one, in the arguments that write each. */
type ClipKind = "sdr" | "pq";

export const CLIPS: Readonly<
  Record<ClipKind, { readonly file: string; readonly args: ReadonlyArray<string> }>
> = {
  sdr: {
    file: "sdr.mp4",
    args: ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"],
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
};

/**
 * Each made clip as a probe reads it, which is what its runs are planned for: a test proves a probe
 * of the clips plans the same arguments (`cpu-measurement.test.ts`).
 */
export const CLIP_STREAMS: Readonly<Record<ClipKind, VideoStream>> = {
  sdr: {
    index: 0,
    codec: "h264",
    profile: "High",
    pixelFormat: "yuv420p",
    bitDepth: 8,
    width: CpuCapacity.pixelsAt(TALLEST) / TALLEST,
    height: TALLEST,
    frameRate: RATE,
    dynamicRange: "sdr",
    fieldOrder: "progressive",
    colour: {},
  },
  pq: {
    index: 0,
    codec: "hevc",
    profile: "Main 10",
    pixelFormat: "yuv420p10le",
    bitDepth: 10,
    width: CpuCapacity.pixelsAt(TALLEST) / TALLEST,
    height: TALLEST,
    frameRate: RATE,
    dynamicRange: "hdr10",
    fieldOrder: "progressive",
    colour: {
      transfer: "smpte2084",
      primaries: "bt2020",
      matrix: "bt2020nc",
      mastering: { minLuminance: 0.0001, maxLuminance: 1000 },
      contentLight: { maxCll: 1000, maxFall: 400 },
    },
  },
};

/**
 * One measured run: the clip it reads, the target its chain is planned for (none decodes alone),
 * and the output height.
 */
interface Run {
  readonly clip: ClipKind;
  readonly target: OutputTarget | undefined;
  readonly height: number;
}

/** A row's run at a height, and the run its cost is taken less: decoding the clip alone. */
interface RowRuns {
  readonly run: Run;
  readonly baseline: Run;
}

const encoding = (clip: ClipKind, target: OutputTarget, height: number): RowRuns => ({
  run: { clip, target, height },
  baseline: { clip, target: undefined, height: TALLEST },
});

/** What each row measures at a height. */
const RUNS: Readonly<Record<CpuCapacity.MeasuredRow, (height: number) => RowRuns>> = {
  "encode.cpu.h264": (height) => encoding("sdr", sdrTarget("h264"), height),
  "encode.cpu.hevc": (height) => encoding("sdr", sdrTarget("hevc"), height),
  "encode.cpu.hevc10": (height) => encoding("pq", hdrTarget("hdr10"), height),
  "encode.cpu.av1": (height) => encoding("sdr", sdrTarget("av1"), height),
};

/**
 * The arguments of `run` over the first `seconds` of `clip`, `stream` being the clip as a probe
 * reads it: its chain as a stream renders it, or decoding alone. None when no chain plans.
 */
export const argsOf = (
  run: { readonly target: OutputTarget | undefined; readonly height: number },
  stream: VideoStream,
  clip: string,
  seconds: number,
): Option.Option<ReadonlyArray<string>> => {
  const head = ["-hide_banner", "-nostdin", "-nostats", "-v", "error"];
  const input = ["-t", String(seconds), "-i", clip];
  const tail = ["-an", "-sn", "-dn", "-f", "null", "-"];

  if (run.target === undefined) return Option.some([...head, ...input, "-map", "0:v:0", ...tail]);
  const source = sourceOf(stream);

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

  if (Result.isFailure(planned)) return Option.none();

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
    ...rendered.output,
    ...tail,
  ]);
};

/** The arguments of `run` over `seconds` of the clip at `clip`. */
const runArgs = (run: Run, clip: string, seconds: number) =>
  argsOf(run, CLIP_STREAMS[run.clip], clip, seconds);

/**
 * Everything a measurement runs, as one text: how each clip is made, every run's arguments with its
 * clip's path left out, the lengths, and the factors. Figures are keyed by it (`keyOf`), so a
 * changed preset, rate control, or thread count measures again.
 */
export const recipe = JSON.stringify({
  picture: CpuCapacity.pictureOf(TALLEST, SECONDS),
  clips: CLIPS,
  seconds: [SECONDS, SHORTER],
  runs: CpuCapacity.MeasuredRow.literals.map((row) =>
    CpuCapacity.MEASURED_HEIGHTS.map((height) => {
      const { run, baseline } = RUNS[row](height);

      return [run, baseline].map((each) =>
        Option.getOrElse(runArgs(each, "{clip}", SECONDS), () => ["unplanned"]),
      );
    }),
  ),
  factors: CpuCapacity.ROW_FACTORS,
});

/** The CPU time the whole machine has spent busy, and in all, in clock ticks, as the kernel counts. */
export interface MachineTimes {
  readonly busy: number;
  readonly total: number;
}

/**
 * The kernel's count of the machine's CPU time (`/proc/stat`'s first line): all of it, and all but
 * idle and waiting on disks. None where there is no such file.
 */
const procStat = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.readFileString("/proc/stat")),
  Effect.map((text): MachineTimes | undefined => {
    const line = text.split("\n", 1)[0] ?? "";
    const fields = line.trim().split(/\s+/u).slice(1, 9).map(Number);

    if (fields.length < 8 || fields.some((value) => !Number.isFinite(value))) return undefined;
    const total = fields.reduce((sum, value) => sum + value, 0);

    return { busy: total - (fields[3] ?? 0) - (fields[4] ?? 0), total };
  }),
  Effect.orElseSucceed(() => undefined),
);

/** Reads the machine's CPU time; tests give the times a machine of theirs would have spent. */
export const MachineCpuTimes = Context.Reference<
  Effect.Effect<MachineTimes | undefined, never, FileSystem.FileSystem>
>("@media/server/CpuMeasurement/MachineCpuTimes", { defaultValue: () => procStat });

/** The rows a measurement takes: every one, unless a test names fewer. */
export const MeasuredRows = Context.Reference<ReadonlyArray<CpuCapacity.MeasuredRow>>(
  "@media/server/CpuMeasurement/MeasuredRows",
  { defaultValue: () => CpuCapacity.MeasuredRow.literals },
);

/** Clock ticks a second in `/proc/stat`'s counts: Linux's `USER_HZ`, 100 on every architecture. */
const TICKS_PER_SECOND = 100;

/**
 * The share of the machine other processes kept busy between `before` and `after`, with `own` CPU
 * seconds of a run of ours taken out; none when either count is missing or no time passed.
 */
export const othersShare = (
  before: MachineTimes | undefined,
  after: MachineTimes | undefined,
  own: number,
): number | undefined => {
  if (before === undefined || after === undefined) return undefined;
  const total = after.total - before.total;

  if (total <= 0) return undefined;

  return Math.max(0, after.busy - before.busy - own * TICKS_PER_SECOND) / total;
};

/**
 * The tightest CPU quota the process is held to: the `cpu.max` of its cgroup (v2, `/proc/self/cgroup`)
 * and of each one above it.
 */
const quotaHere = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const groups = yield* fs.readFileString("/proc/self/cgroup").pipe(Effect.orElseSucceed(() => ""));
  const own = /^0::(\/.*)$/mu.exec(groups)?.[1] ?? "/";
  const parts = own.split("/").filter((part) => part !== "");

  const quotas = yield* Effect.forEach(
    parts.map((_, index) => path.join("/sys/fs/cgroup", ...parts.slice(0, index + 1))),
    (folder) =>
      fs.readFileString(path.join(folder, "cpu.max")).pipe(
        Effect.map(CpuCapacity.quotaOf),
        Effect.orElseSucceed(() => undefined),
      ),
  );

  const root = yield* fs.readFileString("/sys/fs/cgroup/cpu.max").pipe(
    Effect.map(CpuCapacity.quotaOf),
    Effect.orElseSucceed(() => undefined),
  );

  const set = [...quotas, root].filter((quota) => quota !== undefined);

  return set.length === 0 ? undefined : Math.min(...set);
});

/** The CPU this process runs on: its model, the CPUs it may use, and its cgroups' quota. */
export const identify = Effect.fn("CpuMeasurement.identify")(function* () {
  const fs = yield* FileSystem.FileSystem;

  const cpuinfo = yield* fs.readFileString("/proc/cpuinfo").pipe(Effect.orElseSucceed(() => ""));

  return {
    model: /^model name\s*:\s*(.+)$/mu.exec(cpuinfo)?.[1]?.trim() ?? "unknown",
    logicalCpus: availableParallelism(),
    quota: yield* quotaHere(),
  } satisfies CpuCapacity.CpuIdentity;
});

/**
 * A measurement: its figures, and the largest share of the machine other processes kept busy
 * during one of its runs (`othersShare`; none when the machine's CPU time cannot be read).
 */
export interface Measured {
  readonly figures: CpuCapacity.Figures;
  readonly busiest: number | undefined;
}

/** Whether `measured` was taken while other processes left the machine idle (`QUIET_SHARE`). */
export const quiet = (measured: Measured): boolean =>
  measured.busiest !== undefined && measured.busiest < QUIET_SHARE;

/**
 * Measures the rows (`MeasuredRows`) on `cpu` with the build named `buildVersion`, each run after
 * `yieldTo` completes (the capability service's wait for no probe to be waited on). A row whose
 * clip or chain cannot run is left out.
 */
export const measure = Effect.fn("CpuMeasurement.measure")(function* (
  cpu: CpuCapacity.CpuIdentity,
  buildVersion: string,
  yieldTo: Effect.Effect<void>,
) {
  const rows = yield* MeasuredRows;
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const times = yield* MachineCpuTimes;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "media-cpu-measurement-" });
  const made = new Map<ClipKind, Option.Option<string>>();

  const clipOf = Effect.fnUntraced(function* (kind: ClipKind) {
    const known = made.get(kind);

    if (known !== undefined) return known;
    const file = path.join(folder, CLIPS[kind].file);

    const written = yield* tools
      .ffmpegInBackground(
        [
          "-hide_banner",
          "-nostdin",
          "-v",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          CpuCapacity.pictureOf(TALLEST, SECONDS),
          ...CLIPS[kind].args,
          file,
        ],
        { timeout: RUN_LIMIT },
      )
      .pipe(
        Effect.as(Option.some(file)),
        Effect.orElseSucceed(() => Option.none<string>()),
      );

    made.set(kind, written);

    return written;
  });

  /** The largest share of the machine other processes kept busy during a run; none if unknown. */
  let busiest: number | undefined = 0;

  /** One run over `seconds` of its clip: the CPU seconds it used. */
  const timed = Effect.fnUntraced(function* (run: Run, seconds: number) {
    const clip = yield* clipOf(run.clip);
    const args = Option.flatMap(clip, (file) => runArgs(run, file, seconds));

    if (Option.isNone(args)) return Option.none<number>();
    yield* yieldTo;
    const before = yield* times;
    const result = yield* tools.ffmpegTimed(args.value, { timeout: RUN_LIMIT }).pipe(Effect.option);
    const after = yield* times;

    return Option.map(result, ({ user, system }) => {
      const share = othersShare(before, after, user + system);

      busiest = share === undefined || busiest === undefined ? undefined : Math.max(busiest, share);

      return user + system;
    });
  });

  const marginals = new Map<string, Option.Option<number>>();

  /** What `run` costs for two seconds more of its clip; a run several rows share runs once. */
  const marginal = Effect.fnUntraced(function* (run: Run) {
    const name = JSON.stringify(run);
    const known = marginals.get(name);

    if (known !== undefined) return known;
    const [full, shorter] = [yield* timed(run, SECONDS), yield* timed(run, SHORTER)];

    const cost =
      Option.isNone(full) || Option.isNone(shorter)
        ? Option.none<number>()
        : Option.some(full.value - shorter.value);

    marginals.set(name, cost);

    return cost;
  });

  const costs: Partial<Record<CpuCapacity.MeasuredRow, CpuCapacity.RowCost>> = {};

  for (const row of rows) {
    const perFrame: Array<number> = [];

    for (const height of CpuCapacity.MEASURED_HEIGHTS) {
      const { run, baseline } = RUNS[row](height);
      const [measured, base] = [yield* marginal(run), yield* marginal(baseline)];

      if (Option.isNone(measured) || Option.isNone(base)) break;
      const cost = ((measured.value - base.value) / FRAMES) * CpuCapacity.ROW_FACTORS[row][height];

      // A cost two runs' noise brought to nothing or below is no cost: the row stays unmeasured.
      if (!(cost > 0)) break;
      perFrame.push(cost);
    }

    const [perFrame1080, perFrame480] = perFrame;

    if (perFrame1080 !== undefined && perFrame480 !== undefined) {
      costs[row] = { perFrame1080, perFrame480 };
    }
  }

  const measured: Measured = {
    figures: {
      key: CpuCapacity.keyOf(recipe, cpu, buildVersion),
      cpus: CpuCapacity.effectiveCpus(cpu),
      rows: costs,
    },
    busiest,
  };

  return measured;
}, Effect.scoped);
