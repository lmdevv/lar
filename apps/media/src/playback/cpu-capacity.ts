/**
 * What this machine's CPU sustains, as measured (`cpu-measurement.ts`), and what follows from it:
 * the size each software encode is offered at. A measured row's cost is CPU seconds per frame,
 * read from ffmpeg's own clock (`-benchmark`'s user and system time), not wall time: another
 * process on the machine stretches a run's wall time, while its CPU time per frame moves only by
 * what sharing a core's caches and execution units costs. That share is bounded by keeping the
 * lowest cost measured for a key (`merge`), so a server measuring while busy does not conclude it
 * is slow for good, and an idle hour later measures it down. Figures are keyed by the CPU, the
 * cgroup quota, the ffmpeg build, and this recipe (`keyOf`): any change measures again.
 */
import { Schema } from "effect";

import { keepsUp, type OutputCodec } from "./video-ops.ts";

/** The largest picture a software encode is offered at, however fast the CPU. */
export const SOFTWARE_MAX = { width: 1920, height: 1080 } as const;

/** The heights a software encode may be offered at, tallest first. */
export const CPU_HEIGHTS = [SOFTWARE_MAX.height, 720, 576, 480, 360] as const;

/**
 * The two output heights an encoder is measured at; a cost between them is linear in pixels. A
 * filter (the tone map, the deinterlacer) is measured at the first and taken in proportion to
 * pixels below it: it has next to no cost a frame whatever its size, and at 480 lines its cost is
 * under what two runs of the same chain differ by.
 */
export const MEASURED_HEIGHTS = [SOFTWARE_MAX.height, 480] as const;

/** The pixels of a 16:9 picture `height` lines tall, its width rounded to an even number. */
export const pixelsAt = (height: number): number => 2 * Math.round((height * 16) / 9 / 2) * height;

/** `value` rounded to an even number, as picture sizes take. */
const even = (value: number): number => 2 * Math.round(value / 2);

/** The made picture's rate. */
export const PICTURE_RATE = 24;

/**
 * The made picture every row is measured on (`cpu-measurement.ts`), 16:9 and `height` lines tall at
 * `PICTURE_RATE` for `seconds`: testsrc2's moving shapes under a fixed grain, the whole picture
 * panning, so an encoder searches it as it does a camera move over texture.
 */
export const pictureOf = (height: number, seconds: number): string => {
  const width = pixelsAt(height) / height;
  const pan = height / SOFTWARE_MAX.height;
  const size = `${String(even(width * 1.2))}x${String(even(height * 1.2))}`;

  return (
    `testsrc2=s=${size}:r=${String(PICTURE_RATE)}:d=${String(seconds)},` +
    `noise=alls=24:allf=p,crop=${String(width)}:${String(height)}:x=t*${String(96 * pan)}:y=t*${String(48 * pan)}`
  );
};

/**
 * What each encoder's cost on the made picture is multiplied by to stand for the hardest SDR film
 * scene of the transcode benchmark (`transcode-bench`'s `fast` scene: live action, the highest
 * temporal information without a cut). Each is that scene's CPU seconds a frame over the picture's
 * at 1080 lines (the scene's, from its 1920x800, scaled by pixels and less its decoding), on ffmpeg
 * 9.0.1 and the image's 7.1.5, which agreed within 7 %, on one CPU, a Ryzen 9 5950X. No made
 * picture fits the three alike: on that scene x265 costs 3.5 times what x264 does, on testsrc2
 * under any grain at most twice. The `fast` scene measured on another CPU falsifies them where its
 * ratios to the picture differ; a real film clip measured in the picture's place takes factors of 1.
 */
export const CLIP_FACTORS: Readonly<Record<OutputCodec, number>> = {
  h264: 0.85,
  hevc: 1.8,
  av1: 1.33,
};

/**
 * How figures are measured: the version of the rows, the sizes, and the arithmetic, the made
 * picture, and the encoders' factors. Part of the key (`keyOf`), so figures measured another way
 * are never read as these.
 */
const RECIPE = {
  version: 2,
  picture: pictureOf(SOFTWARE_MAX.height, 3),
  factors: CLIP_FACTORS,
} as const;

/**
 * The rows measured: each software encoder the service runs, by output codec, and libx265 again
 * at 10 bits (HEVC Main 10 in HDR10, the encode that keeps HDR), and the CPU stages a GPU chain can
 * hold whose cost is more than a rounding (the tone map costs more than most whole software
 * encodes; the deinterlacer runs on every frame of an interlaced source).
 */
export const MeasuredRow = Schema.Literals([
  "encode.cpu.h264",
  "encode.cpu.hevc",
  "encode.cpu.hevc10",
  "encode.cpu.av1",
  "tonemap.cpu",
  "deinterlace.cpu",
]);

/** A measured row. */
export type MeasuredRow = typeof MeasuredRow.Type;

/** The encode row on the CPU of `codec` at `depth` bits: HEVC at 10 has its own. */
export const encodeRowOf = (codec: OutputCodec, depth = 8): MeasuredRow =>
  codec === "hevc" && depth === 10 ? "encode.cpu.hevc10" : `encode.cpu.${codec}`;

/**
 * A row's cost: CPU seconds per frame at each measured height (an encoder's as of the hardest film
 * scene, `CLIP_FACTORS`), and how many CPUs one run kept busy.
 */
const RowCost = Schema.Struct({
  perFrame1080: Schema.Finite,
  perFrame480: Schema.Finite,
  /** CPU time over wall time of a run measured while the machine was otherwise idle. */
  parallelism: Schema.Finite,
});

/** A row's cost. */
export type RowCost = typeof RowCost.Type;

/** The CPU the service runs on, as figures are keyed by it. */
export interface CpuIdentity {
  /** The model `/proc/cpuinfo` names, such as `AMD Ryzen 9 5950X 16-Core Processor`. */
  readonly model: string;
  /** The CPUs the process may run on (`os.availableParallelism`). */
  readonly logicalCpus: number;
  /** The cgroup's CPU quota, in CPUs (`cpu.max`), when one is set. */
  readonly quota: number | undefined;
}

/** The CPUs the service may use: the logical CPUs, or the cgroup's quota where that is less. */
export const effectiveCpus = (cpu: CpuIdentity): number =>
  Math.min(cpu.logicalCpus, cpu.quota ?? Number.POSITIVE_INFINITY);

/**
 * The quota a cgroup v2 `cpu.max` file states, in CPUs: `max 100000` sets none, `200000 100000`
 * two CPUs. A file it cannot read sets none.
 */
export const quotaOf = (text: string): number | undefined => {
  const [quota, period] = text.trim().split(/\s+/u);
  const allowed = Number(quota);
  const length = Number(period);

  return quota === "max" || !(allowed > 0) || !(length > 0) ? undefined : allowed / length;
};

/** What figures are keyed by: the recipe, the CPU, its quota, and the ffmpeg build's version line. */
export const keyOf = (cpu: CpuIdentity, buildVersion: string): string =>
  JSON.stringify([RECIPE, cpu.model, cpu.logicalCpus, cpu.quota ?? null, buildVersion]);

/**
 * Measured figures: their key, the CPUs they were measured with, whether every run of them started
 * while the machine was otherwise idle (`quiet`; such figures are not measured again), and the cost
 * of each row that measured (one that failed to run is absent, and offered as an unmeasured row
 * is).
 */
export const Figures = Schema.Struct({
  key: Schema.String,
  cpus: Schema.Finite,
  quiet: Schema.Boolean,
  rows: Schema.Struct({
    "encode.cpu.h264": Schema.optionalKey(RowCost),
    "encode.cpu.hevc": Schema.optionalKey(RowCost),
    "encode.cpu.hevc10": Schema.optionalKey(RowCost),
    "encode.cpu.av1": Schema.optionalKey(RowCost),
    "tonemap.cpu": Schema.optionalKey(RowCost),
    "deinterlace.cpu": Schema.optionalKey(RowCost),
  }),
});

/** Measured figures. */
export type Figures = typeof Figures.Type;

/** Figures as the data folder keeps them. */
export const StoredFigures = Schema.fromJsonString(Figures);

/**
 * `stored` and `fresh` figures of one key as one: each row's lowest cost at each height, and the
 * most CPUs a run of it was seen to keep busy, quiet where either was. A row only one of them has
 * is kept as it is. Figures of another key are not merged: `fresh` stands alone.
 */
export const merge = (stored: Figures | undefined, fresh: Figures): Figures => {
  if (stored === undefined || stored.key !== fresh.key) return fresh;
  const rows: Partial<Record<MeasuredRow, RowCost>> = {};

  for (const row of MeasuredRow.literals) {
    const [old, cost] = [stored.rows[row], fresh.rows[row]];

    const kept =
      old === undefined || cost === undefined
        ? (cost ?? old)
        : {
            perFrame1080: Math.min(old.perFrame1080, cost.perFrame1080),
            perFrame480: Math.min(old.perFrame480, cost.perFrame480),
            parallelism: Math.max(old.parallelism, cost.parallelism),
          };

    if (kept !== undefined) rows[row] = kept;
  }

  return { ...fresh, quiet: stored.quiet || fresh.quiet, rows };
};

/**
 * A row's CPU seconds per frame at an output `height` lines tall, linear in pixels through its two
 * measured heights, and never under a quarter of its 480-line cost: a frame costs some decoding
 * and setting up however few its pixels, which a straight line through two points can miss.
 */
export const costPerFrame = (cost: RowCost, height: number): number => {
  const [tall, short] = MEASURED_HEIGHTS.map(pixelsAt);
  const slope = (cost.perFrame1080 - cost.perFrame480) / ((tall ?? 1) - (short ?? 0));

  return Math.max(
    cost.perFrame480 / 4,
    cost.perFrame480 + slope * (pixelsAt(height) - (short ?? 0)),
  );
};

/**
 * What one run of `row` sustains at each of `CPU_HEIGHTS`, shortest first, in the form a GPU row's
 * measured `throughput` takes: the CPUs it keeps busy, at most the machine's, over its cost per
 * frame. None when the row was not measured.
 */
export const throughputOf = (
  figures: Figures,
  row: MeasuredRow,
): ReadonlyArray<readonly [height: number, framesPerSecond: number]> | undefined => {
  const cost = figures.rows[row];

  if (cost === undefined) return undefined;
  const busy = Math.min(cost.parallelism, figures.cpus);

  return CPU_HEIGHTS.toReversed().map((height) => [height, busy / costPerFrame(cost, height)]);
};

/**
 * The tallest of `CPU_HEIGHTS` at which one software encode of `codec` at `depth` bits keeps up with
 * a source of `frameRate` (`keepsUp`, the rule GPU rows follow), or the shortest for H.264, which is
 * always offered at some size. An encode that keeps up at none is not offered on the CPU
 * (`undefined`); with its row unmeasured, it is offered up to the tallest.
 */
export const cpuEncodeHeight = (
  figures: Figures | undefined,
  codec: OutputCodec,
  frameRate: number | undefined,
  depth = 8,
): number | undefined => {
  const throughput =
    figures === undefined ? undefined : throughputOf(figures, encodeRowOf(codec, depth));

  if (throughput === undefined) return CPU_HEIGHTS[0];
  const kept = CPU_HEIGHTS.find((height) => keepsUp({ throughput }, height, frameRate));

  return kept ?? (codec === "h264" ? CPU_HEIGHTS.at(-1) : undefined);
};
