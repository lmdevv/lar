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

/** `value` to the nearest whole number, halves to the even one, as C's `llrint` rounds. */
const llrint = (value: number): number => {
  const floor = Math.floor(value);
  const fraction = value - floor;

  if (Math.abs(fraction - 0.5) > 1e-9) return Math.round(value);

  return floor % 2 === 0 ? floor : floor + 1;
};

/** A time ffmpeg reads from an argument, in microseconds, as it parses one. */
const micros = (text: string): number => Math.round(Number(text) * 1e6);

/** The forced keyframe times of a run's arguments, in microseconds. */
const forcedOf = (args: ReadonlyArray<string>): ReadonlyArray<number> =>
  (after(args, "-force_key_frames") ?? "").split(",").map(micros);

/**
 * What ffmpeg does with one run, by its source (fftools 7.1 and 9): the run's first frame goes to
 * the encoder on the slot of its grid nearest its time (`llrint`), each later one a slot on (the
 * HLS muxer is not variable-rate); each frame takes the next forced time when its slot's time is at
 * or after it, one forced time a frame; a seek keeps the frames whose own time is at or after it.
 * Returns, for each forced time in order, the index of the frame it fell on.
 */
const forcedFrames = (
  frames: ReadonlyArray<number>,
  [num, den]: readonly [number, number],
  first: number,
  forced: ReadonlyArray<number>,
): ReadonlyArray<number> => {
  const slot0 = llrint((frames[first] ?? 0) * (num / den));
  const fell: Array<number> = [];

  for (let index = first; index < frames.length && fell.length < forced.length; index += 1) {
    const slot = slot0 + (index - first);

    // slot * den / num seconds against a forced time in microseconds, in whole numbers.
    if (slot * den * 1e6 >= (forced[fell.length] ?? Number.POSITIVE_INFINITY) * num) {
      fell.push(index);
    }
  }

  return fell;
};

/**
 * A source: frames a rate apart from a first picture one to three slots in, off its slot by up to
 * half a slot either way, its times held exactly or in Matroska's milliseconds. A picture exactly
 * half a slot off is a tie `llrint` sends to the even slot, so the slot a run puts it on depends on
 * where the run starts, on main as here (`openingOf`): in milliseconds the pictures keep more than
 * a millisecond from that, and at 1000 fps, where every millisecond is a slot, sit on the grid.
 */
interface Source {
  readonly rate: readonly [number, number];
  readonly frames: ReadonlyArray<number>;
}

const source = fc
  .record({
    rate: fc.constantFrom(...RATES),
    framesIn: fc.integer({ min: 0, max: 2 }),
    phase: fc.double({ min: -0.49, max: 0.49, noNaN: true }),
    timeBase: fc.constantFrom("exact", "milliseconds"),
  })
  .map(({ rate, framesIn, phase: drawn, timeBase }): Source => {
    const slot = rate[1] / rate[0];
    const bound = timeBase === "milliseconds" ? Math.max(0, 0.5 - 0.0015 / slot) : 0.49;
    const phase = Math.max(-bound, Math.min(bound, drawn));
    const count = Math.ceil(46 / slot);

    const frames = Array.from({ length: count }, (_, index) => {
      const time = (framesIn + 1 + phase + index) * slot;

      return timeBase === "milliseconds" ? Math.round(time * 1000) / 1000 : time;
    });

    return { rate, frames };
  });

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
        ({ rate, frames }, seconds) => {
          const sourceStart = frames[0] ?? 0;

          const starts = [
            sourceStart,
            ...seconds.toSorted((a, b) => a - b).map((n) => sourceStart + n),
          ];

          const fps = rate[0] / rate[1];

          // Clear of ties, ffmpeg puts each picture on the same slot in a run from the start and in a
          // run started at it.
          const slot0 = llrint(sourceStart * fps);
          expect(frames.every((time, index) => llrint(time * fps) === slot0 + index)).toBe(true);
          const whole = hlsCommand(runOf(sourceStart, sourceStart, starts, fps)).args;
          const keyed = forcedFrames(frames, rate, 0, forcedOf(whole));

          // Only the first frame among the first two is a keyframe.
          expect(keyed[0]).toBe(0);
          expect(keyed[1] === undefined || keyed[1] > 1).toBe(true);

          for (const [at, start] of starts.entries()) {
            if (at === 0) continue;
            const opened = keyed[at];

            if (opened === undefined) continue;
            const run = hlsCommand(runOf(start, sourceStart, starts.slice(at), fps)).args;
            const seek = micros(after(run, "-ss") ?? "0") + micros(String(sourceStart));
            const first = frames.findIndex((time) => Math.round(time * 1e6) >= seek);

            // A run started at the segment begins with the frame a run from the start keys there,
            expect(first, `start ${String(start)} at ${String(fps)} fps`).toBe(opened);
            // keys that frame too, and no other of its first two,
            const own = forcedFrames(frames, rate, first, forcedOf(run));
            expect(own[0]).toBe(first);
            expect(own[1] === undefined || own[1] > first + 1).toBe(true);

            // and the segment's fragment starts within the 5 ms that groups it there.
            const slot = llrint((frames[0] ?? 0) * fps) + opened;
            expect(slot / fps).toBeGreaterThanOrEqual(start - 0.005);
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it("never keys a later frame than a keyframe forced at the planned start itself", () => {
    fc.assert(
      fc.property(source, fc.integer({ min: 1, max: 44 }), ({ rate, frames }, n) => {
        const sourceStart = frames[0] ?? 0;
        const fps = rate[0] / rate[1];
        const start = sourceStart + n;
        const args = hlsCommand(runOf(sourceStart, sourceStart, [sourceStart, start], fps)).args;
        const times = (after(args, "-force_key_frames") ?? "").split(",").map(micros);
        const keyed = forcedFrames(frames, rate, 0, times);
        const atStart = forcedFrames(frames, rate, 0, [0, micros(start.toFixed(6))]);

        if (keyed[1] !== undefined && atStart[1] !== undefined) {
          expect(keyed[1]).toBeLessThanOrEqual(atStart[1]);
        }
      }),
      { numRuns: 400 },
    );
  });
});
