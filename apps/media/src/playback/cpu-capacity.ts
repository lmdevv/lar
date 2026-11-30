/**
 * What this machine's CPU sustains, as measured (`cpu-measurement.ts`), and what follows from it:
 * the size each software encode is offered at. A row's cost is CPU seconds per frame, read from
 * ffmpeg's own clock (`-benchmark`'s user and system time), not wall time: another process
 * stretches a run's wall time, while its CPU time per frame moves only by what sharing a core's
 * caches and execution units costs, and figures are kept only from measurements that other
 * processes left the machine idle for.
 * One encode is taken to run at the CPUs the service may use over its cost a frame. No encode
 * outruns that, as none can use more CPU than there is, so the rule errs toward offering: it
 * offers a size wherever one encode really keeps up there, and holds back a size the CPU carries
 * only where a cost is overstated, which the factors are chosen not to do (`ROW_FACTORS`). A size
 * offered that the CPU cannot carry costs what offering every size up to 1080 lines does.
 * Figures are keyed by what the measurement runs, the CPU, its quota, and the ffmpeg build
 * (`keyOf`): any change measures again.
 */
import { createHash } from "node:crypto";

import { Schema } from "effect";

import type { OutputCodec } from "./video-ops.ts";

/** The largest picture a software encode is offered at, however fast the CPU. */
export const SOFTWARE_MAX = { width: 1920, height: 1080 } as const;

/** The heights a software encode may be offered at, tallest first. */
export const CPU_HEIGHTS = [SOFTWARE_MAX.height, 720, 576, 480, 360] as const;

/** The two output heights an encoder is measured at; a cost between them is linear in pixels. */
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
 * The rows measured: each software encoder the service runs, by output codec, and libx265 again
 * at 10 bits (HEVC Main 10 in HDR10, the encode that keeps HDR).
 */
export const MeasuredRow = Schema.Literals([
  "encode.cpu.h264",
  "encode.cpu.hevc",
  "encode.cpu.hevc10",
  "encode.cpu.av1",
]);

/** A measured row. */
export type MeasuredRow = typeof MeasuredRow.Type;

/** The encode row on the CPU of `codec` at `depth` bits: HEVC at 10 has its own. */
export const encodeRowOf = (codec: OutputCodec, depth = 8): MeasuredRow =>
  codec === "hevc" && depth === 10 ? "encode.cpu.hevc10" : `encode.cpu.${codec}`;

/**
 * What each row's cost on the made picture is multiplied by at each measured height to stand for
 * real film, chosen so a cost is never overstated against the scenes it was measured on: the
 * lowest, over ffmpeg 9.0.2 and the image's 7.1.5, of the scene's encode cost over the picture's at
 * that height, and of what one real encode's speed allows (its CPUs over its frames a second, over
 * the picture's cost, on the whole machine and held to four cores, where 10-bit HEVC ran faster
 * than its scenes' ratio says), less 5 % for what two measurements of the picture differ by. Real
 * film costs a different share of its 1080-line cost at 480 lines than the picture does, so each
 * height has its own. The scene is the transcode benchmark's hardest SDR one (`fast`: live action,
 * the highest temporal information without a cut) as it is (1920x800) and made 1080 lines tall,
 * and its HDR10 one likewise for 10-bit HEVC, each through the service's own chain, less decoding,
 * as at the picture's 16:9 size. Measured on one CPU, a Ryzen 9 5950X: another CPU whose ratios to
 * the picture differ makes them err there, and a real film clip measured in the picture's place
 * takes factors of 1.
 */
export const ROW_FACTORS: Readonly<
  Record<MeasuredRow, Readonly<Record<(typeof MEASURED_HEIGHTS)[number], number>>>
> = {
  "encode.cpu.h264": { 1080: 0.82, 480: 1.06 },
  "encode.cpu.hevc": { 1080: 1.31, 480: 1.07 },
  "encode.cpu.hevc10": { 1080: 1.57, 480: 1.59 },
  "encode.cpu.av1": { 1080: 1.01, 480: 1.11 },
};

/** A row's cost: CPU seconds per frame at each measured height, as of real film (`ROW_FACTORS`). */
const RowCost = Schema.Struct({
  perFrame1080: Schema.Finite.check(Schema.isGreaterThan(0)),
  perFrame480: Schema.Finite.check(Schema.isGreaterThan(0)),
});

/** A row's cost. */
export type RowCost = typeof RowCost.Type;

/** The CPU the service runs on, as figures are keyed by it. */
export interface CpuIdentity {
  /** The model `/proc/cpuinfo` names, such as `AMD Ryzen 9 5950X 16-Core Processor`. */
  readonly model: string;
  /** The CPUs the process may run on (`os.availableParallelism`). */
  readonly logicalCpus: number;
  /** The tightest CPU quota of the process's cgroup and those above it, in CPUs, when one is set. */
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

/**
 * What figures are keyed by: `recipe` (everything the measurement runs, as its arguments, the made
 * picture, and the factors say it), the CPU, its quota, and the ffmpeg build's version line.
 */
export const keyOf = (recipe: string, cpu: CpuIdentity, buildVersion: string): string =>
  JSON.stringify({
    recipe: createHash("sha256").update(recipe).digest("hex"),
    model: cpu.model,
    logicalCpus: cpu.logicalCpus,
    quota: cpu.quota ?? null,
    build: buildVersion,
  });

/**
 * Figures measured while other processes left the machine idle: their key, the CPUs they were
 * measured with, and the cost of each row that measured (one that failed to run is absent, and
 * offered as an unmeasured row is).
 */
export const Figures = Schema.Struct({
  key: Schema.String,
  cpus: Schema.Finite.check(Schema.isGreaterThan(0)),
  rows: Schema.Struct({
    "encode.cpu.h264": Schema.optionalKey(RowCost),
    "encode.cpu.hevc": Schema.optionalKey(RowCost),
    "encode.cpu.hevc10": Schema.optionalKey(RowCost),
    "encode.cpu.av1": Schema.optionalKey(RowCost),
  }),
});

/** Measured figures. */
export type Figures = typeof Figures.Type;

/** Figures as the data folder keeps them. */
export const StoredFigures = Schema.fromJsonString(Figures);

/**
 * `stored` and `fresh` figures of one key as one: each row's lowest cost at each height. A row only
 * one of them has is kept as it is. Figures of another key are not merged: `fresh` stands alone.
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
          };

    if (kept !== undefined) rows[row] = kept;
  }

  return { ...fresh, rows };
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

/** How many times the source's frame rate one encode must be able to run at to be offered. */
export const CPU_MARGIN = 1.25;

/** The frame rate a source whose rate is unknown is held to, as levels hold it. */
const UNKNOWN_FRAME_RATE = 60;

/**
 * The frames a second one encode of `row` can run at, at most, at an output `height` lines tall:
 * the CPUs the figures were measured with over its cost a frame. None when the row was not
 * measured.
 */
export const fastestAt = (
  figures: Figures,
  row: MeasuredRow,
  height: number,
): number | undefined => {
  const cost = figures.rows[row];

  return cost === undefined ? undefined : figures.cpus / costPerFrame(cost, height);
};

/**
 * The tallest of `CPU_HEIGHTS` at which one software encode of `codec` at `depth` bits can run at
 * `CPU_MARGIN` times a source of `frameRate` (a source of unknown rate is held to 60), or the
 * shortest for H.264, which is always offered at some size. An encode that can at none is not
 * offered on the CPU (`undefined`); with its row unmeasured, it is offered up to the tallest.
 */
export const cpuEncodeHeight = (
  figures: Figures | undefined,
  codec: OutputCodec,
  frameRate: number | undefined,
  depth = 8,
): number | undefined => {
  const row = encodeRowOf(codec, depth);

  if (figures?.rows[row] === undefined) return CPU_HEIGHTS[0];
  const needed = CPU_MARGIN * (frameRate ?? UNKNOWN_FRAME_RATE);
  const kept = CPU_HEIGHTS.find((height) => (fastestAt(figures, row, height) ?? 0) >= needed);

  return kept ?? (codec === "h264" ? CPU_HEIGHTS.at(-1) : undefined);
};
