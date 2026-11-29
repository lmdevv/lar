import * as fc from "fast-check";
import { Result } from "effect";
import { describe, expect, it } from "vitest";

import { SDR_BT709 } from "../testing/colours.ts";
import { AudioPlan, VideoPlan } from "./playback-decision.ts";
import { type HlsCommand, hlsCommand } from "./transcode-command.ts";
import { candidateKeys, planVideo, type VideoIntent } from "./video-pipeline.ts";
import { sdrTarget, type SourceVideo } from "./video-ops.ts";

/** A CPU H.264 encode planned at `frameRate`. */
const encodeAt = (frameRate: number) => {
  const source: SourceVideo = {
    codec: "h264",
    pixelFormat: "yuv420p",
    depth: 8,
    colour: SDR_BT709,
    scan: "progressive",
    width: 640,
    height: 360,
  };

  const intent: VideoIntent = {
    targets: [sdrTarget("h264")],
    frameRate,
    bounds: { width: 640, height: 360 },
    cpuEncodeBounds: { width: 1920, height: 1080 },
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

  if (Result.isFailure(planned)) throw new Error(JSON.stringify(planned.failure));

  return VideoPlan.Encode({ intent, ...planned.success });
};

/** The rates sources come at: their numerator and denominator, as ffmpeg holds them. */
const RATES: ReadonlyArray<readonly [number, number]> = [
  [24_000, 1001],
  [24, 1],
  [25, 1],
  [30_000, 1001],
  [50, 1],
  [60_000, 1001],
  [120, 1],
  [240, 1],
  [1000, 1],
];

/** The value after `flag` in `args`. */
const after = (args: ReadonlyArray<string>, flag: string): string | undefined =>
  args[args.indexOf(flag) + 1];

/** `a × b / c` to the nearest whole number, halves away from zero, as `av_rescale` rounds. */
const rescale = (a: bigint, b: bigint, c: bigint): bigint => {
  const product = a * b;
  const sign = product < 0n ? -1n : 1n;

  return (sign * (2n * sign * product + c)) / (2n * c);
};

/** A time ffmpeg reads from an argument, in microseconds, as it parses one. */
const micros = (text: string): number => Math.round(Number(text) * 1e6);

/** ffmpeg's `av_log2`: the index of the highest set bit. */
const log2 = (value: number): number => Math.floor(Math.log2(value));

/**
 * The slot of the encoder's grid at `rate` that ffmpeg puts a run's first frame on, a frame at
 * `pts` in a time base of 1/`timeBase` (fftools 7.1 and 9, `adjust_frame_pts_to_encoder_tb`): its
 * time in slots, kept to `extra` more bits and rounded to the nearest of those, nudged by 2^-17
 * toward the later slot when it is not whole, then rounded to the nearest slot (`llrint`, halves
 * to the even one, which the nudge leaves none of).
 */
const firstSlot = (
  pts: number,
  timeBase: number,
  [num, den]: readonly [number, number],
): number => {
  const extra = Math.min(16, Math.max(0, 29 - log2(num)));
  const scaled = rescale(BigInt(pts), BigInt(num) << BigInt(extra), BigInt(timeBase) * BigInt(den));
  const one = 1n << BigInt(extra);
  const whole = scaled / one;
  const part = scaled % one;

  if (part === 0n) return Number(whole);

  // part / one + 2^-17 against one half, in whole numbers.
  return Number(whole) + (part * (1n << 17n) + one > one << 16n ? 1 : 0);
};

/** The forced keyframe times of a run's arguments, in microseconds. */
const forcedOf = (args: ReadonlyArray<string>): ReadonlyArray<number> =>
  (after(args, "-force_key_frames") ?? "").split(",").map(micros);

/**
 * A source: its rate as ffmpeg reads it, its time base, its pictures' times in that time base, and
 * where the file starts (its sound may start before its picture), also in that time base.
 */
interface Source {
  readonly rate: readonly [number, number];
  readonly timeBase: number;
  readonly pts: ReadonlyArray<number>;
  readonly startPts: number;
}

/** Where the file starts, in seconds, as the probe and ffmpeg read it (microseconds). */
const startOf = ({ startPts, timeBase }: Source): number =>
  Number(rescale(BigInt(startPts), 1_000_000n, BigInt(timeBase))) / 1e6;

/**
 * What ffmpeg does with one run of `source`, by its source: the run's first frame goes to the slot
 * `firstSlot` gives, each later one a slot on (the HLS muxer is not variable-rate); each frame
 * takes the next forced time when its slot's time is at or after it, one forced time a frame.
 * Returns, for each forced time in order, the index of the frame it fell on.
 */
const forcedFrames = (
  source: Source,
  first: number,
  forced: ReadonlyArray<number>,
): ReadonlyArray<number> => {
  const [num, den] = source.rate;
  const slot0 = firstSlot(source.pts[first] ?? 0, source.timeBase, source.rate);
  const fell: Array<number> = [];

  for (let index = first; index < source.pts.length && fell.length < forced.length; index += 1) {
    const slot = slot0 + (index - first);

    // slot * den / num seconds against a forced time in microseconds, in whole numbers.
    if (slot * den * 1e6 >= (forced[fell.length] ?? Number.POSITIVE_INFINITY) * num) {
      fell.push(index);
    }
  }

  return fell;
};

/**
 * The first picture a run seeking to `seek` keeps: ffmpeg's trim keeps the frames at or after the
 * seek plus the file's start, rounded into the stream's time base.
 */
const keptFrom = (source: Source, seek: string): number => {
  const from = micros(seek) + Math.round(startOf(source) * 1e6);
  const bound = Number(rescale(BigInt(from), BigInt(source.timeBase), 1_000_000n));

  return source.pts.findIndex((pts) => pts >= bound);
};

/**
 * Whether every picture of `source` lands on its own nearest slot whichever picture a run starts
 * at: outside the stated limit, a picture within its time base's rounding of half a slot.
 */
const onOwnSlots = (source: Source): boolean => {
  const slot0 = firstSlot(source.pts[0] ?? 0, source.timeBase, source.rate);

  return source.pts.every(
    (pts, index) => firstSlot(pts, source.timeBase, source.rate) === slot0 + index,
  );
};

/** Pictures at `spacing` seconds apart from `first` s, `timeBase` ticks a second, 46 s of them. */
const picturesAt = (first: number, spacing: number, timeBase: number): ReadonlyArray<number> =>
  Array.from({ length: Math.ceil(46 / spacing) }, (_, index) =>
    Math.round((first + index * spacing) * timeBase),
  );

/**
 * Sources as files hold them: a first picture one to three slots in and off its slot by up to half
 * a slot either way, its times exact to 90 kHz (MPEG-TS) or Matroska's milliseconds, and its sound
 * starting with it or up to three frames before it; pictures exactly half a slot off, which ffmpeg
 * sends to the later slot in every run; and Matroska at 59.94 fps, whose rate ffmpeg reads as
 * 19001/317.
 */
const source: fc.Arbitrary<Source> = fc.oneof(
  fc
    .record({
      rate: fc.constantFrom(...RATES),
      framesIn: fc.integer({ min: 0, max: 2 }),
      phase: fc.double({ min: -0.5, max: 0.5, noNaN: true, maxExcluded: true }),
      timeBase: fc.constantFrom(1000, 90_000),
      lead: fc.oneof(fc.constant(0), fc.double({ min: 0, max: 3, noNaN: true })),
    })
    .map(({ rate, framesIn, phase, timeBase, lead }): Source => {
      const slot = rate[1] / rate[0];
      const first = (framesIn + 1 + phase) * slot;
      const pts = picturesAt(first, slot, timeBase);

      return { rate, timeBase, pts, startPts: Math.round((first - lead * slot) * timeBase) };
    }),
  fc.constantFrom<readonly [number, number]>([25, 1], [50, 1]).map((rate): Source => {
    const slot = rate[1] / rate[0];
    const pts = picturesAt(1.5 * slot, slot, 1000);

    return { rate, timeBase: 1000, pts, startPts: pts[0] ?? 0 };
  }),
  fc
    .record({
      framesIn: fc.integer({ min: 0, max: 2 }),
      phase: fc.double({ min: -0.5, max: 0.5, noNaN: true, maxExcluded: true }),
      lead: fc.oneof(fc.constant(0), fc.double({ min: 0, max: 3, noNaN: true })),
    })
    .map(({ framesIn, phase, lead }): Source => {
      const slot = 1001 / 60_000;
      const first = (framesIn + 1 + phase) * slot;
      const pts = picturesAt(first, slot, 1000);

      return {
        rate: [19_001, 317],
        timeBase: 1000,
        pts,
        startPts: Math.round((first - lead * slot) * 1000),
      };
    }),
);

const runOf = (
  from: number,
  sourceStart: number,
  segmentStarts: ReadonlyArray<number>,
  rate: number,
): HlsCommand => ({
  input: "/media/Film (2021).mkv",
  sourceStart,
  from,
  videoIndex: 0,
  videoCodec: "h264",
  video: encodeAt(rate),
  audio: AudioPlan.None(),
  audioCodec: "",
  copiedAudioEnd: undefined,
  segmentStarts,
  files: {},
  previousStart: undefined,
  outputDirectory: "/tmp/stream/1",
});

describe("where a segment opens", () => {
  it("is the frame a run started at the segment begins with, a run from the start keys it, and no run keys its second frame", () => {
    fc.assert(
      fc.property(
        source,
        fc.uniqueArray(fc.integer({ min: 1, max: 44 }), { minLength: 1, maxLength: 6 }),
        (drawn, seconds) => {
          fc.pre(onOwnSlots(drawn));
          const sourceStart = startOf(drawn);

          const starts = [
            sourceStart,
            ...seconds.toSorted((a, b) => a - b).map((n) => sourceStart + n),
          ];

          const fps = drawn.rate[0] / drawn.rate[1];
          const whole = hlsCommand(runOf(sourceStart, sourceStart, starts, fps)).args;
          const keyed = forcedFrames(drawn, 0, forcedOf(whole));

          // Only the first frame among the first two is a keyframe.
          expect(keyed[0]).toBe(0);
          expect(keyed[1] === undefined || keyed[1] > 1).toBe(true);

          for (const [at, start] of starts.entries()) {
            if (at === 0) continue;
            const opened = keyed[at];

            if (opened === undefined) continue;
            const run = hlsCommand(runOf(start, sourceStart, starts.slice(at), fps)).args;
            const first = keptFrom(drawn, after(run, "-ss") ?? "0");

            // A run started at the segment begins with the frame a run from the start keys there,
            expect(first, `start ${String(start)} at ${String(fps)} fps`).toBe(opened);
            // keys that frame too, and no other of its first two,
            const own = forcedFrames(drawn, first, forcedOf(run));
            expect(own[0]).toBe(first);
            expect(own[1] === undefined || own[1] > first + 1).toBe(true);

            // and the segment's fragment starts within the 5 ms that groups it there.
            const slot = firstSlot(drawn.pts[0] ?? 0, drawn.timeBase, drawn.rate) + opened;
            expect((slot * drawn.rate[1]) / drawn.rate[0]).toBeGreaterThanOrEqual(start - 0.005);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it("keys no run's second frame, inside the stated limit too, whatever picture its seek keeps first", () => {
    fc.assert(
      fc.property(
        source,
        fc.uniqueArray(fc.integer({ min: 1, max: 44 }), { minLength: 1, maxLength: 6 }),
        (drawn, seconds) => {
          const sourceStart = startOf(drawn);
          const fps = drawn.rate[0] / drawn.rate[1];

          const starts = [
            sourceStart,
            ...seconds.toSorted((a, b) => a - b).map((n) => sourceStart + n),
          ];

          for (const [at, start] of starts.entries()) {
            const run = hlsCommand(runOf(start, sourceStart, starts.slice(at), fps)).args;
            const first = at === 0 ? 0 : keptFrom(drawn, after(run, "-ss") ?? "0");

            if (first < 0) continue;
            const own = forcedFrames(drawn, first, forcedOf(run));

            expect(own[0], `start ${String(start)} at ${String(fps)} fps`).toBe(first);
            expect(own[1] === undefined || own[1] > first + 1).toBe(true);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it("never keys a later frame than a keyframe forced at the planned start itself", () => {
    fc.assert(
      fc.property(source, fc.integer({ min: 1, max: 44 }), (drawn, n) => {
        fc.pre(onOwnSlots(drawn));
        const sourceStart = startOf(drawn);
        const fps = drawn.rate[0] / drawn.rate[1];
        const start = sourceStart + n;
        const args = hlsCommand(runOf(sourceStart, sourceStart, [sourceStart, start], fps)).args;
        const keyed = forcedFrames(drawn, 0, forcedOf(args));
        const atStart = forcedFrames(drawn, 0, [0, micros(start.toFixed(6))]);

        if (keyed[1] !== undefined && atStart[1] !== undefined) {
          expect(keyed[1]).toBeLessThanOrEqual(atStart[1]);
        }
      }),
      { numRuns: 400 },
    );
  });
});
