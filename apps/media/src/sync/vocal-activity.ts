/**
 * How strongly a voice seems to be present in a file's audio, 50 times a second. Dialogue and lead
 * vocals sit in the middle of the mix and between about 400 and 2,300 Hz, while music, effects,
 * and crowds spread to the sides, so each value is the loudness of that band in the middle of the
 * mix less half its loudness at the sides, measured against the seconds around it. It needs no
 * language, no model, and no network; `timing-fit.ts` decides what it proves.
 */
import { Effect, Schema, Stream } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import type { Line } from "./timing-fit.ts";

/** The time one value covers. */
export const FRAME_MS = 20;

const RATE = 8000;

const HOP = (RATE * FRAME_MS) / 1000;

const WINDOW = 256;

/** Edges of the bands the loudness is averaged over, in FFT bins of 31.25 Hz. */
const BANDS = [12, 16, 20, 25, 31, 38, 46, 56, 68, 74] as const;

const CHANNELS = 2;

const FRAME_BYTES = WINDOW * CHANNELS * 2;

const HOP_BYTES = HOP * CHANNELS * 2;

/** Loudness below this is digital silence or coding noise, not a quiet voice. */
const FLOOR = 1e-6;

const SIDE_WEIGHT = 0.5;

/** The seconds each value is compared against, half on either side. */
const AROUND_FRAMES = 500;

const SMOOTH_FRAMES = 2;

const CLIP = 2.5;

/** The longest audio read; a longer file is not aligned. */
const MAX_FRAMES = (12 * 3600 * 1000) / FRAME_MS;

/** The audio could not be read through, or is longer than the service reads. */
class ActivityUnavailable extends Schema.TaggedError<
  ActivityUnavailable,
  { readonly brand: unique symbol }
>()("ActivityUnavailable", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Vocal activity unavailable: the audio could not be read";
  }
}

const hann = Float64Array.from(
  { length: WINDOW },
  (_, index) => 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / WINDOW),
);

const cosines = Float64Array.from({ length: WINDOW / 2 }, (_, k) =>
  Math.cos((2 * Math.PI * k) / WINDOW),
);

const sines = Float64Array.from({ length: WINDOW / 2 }, (_, k) =>
  Math.sin((2 * Math.PI * k) / WINDOW),
);

const reversed = Uint16Array.from({ length: WINDOW }, (_, index) => {
  let bits = 0;

  for (let bit = 1, left = index; bit < WINDOW; bit <<= 1, left >>= 1) {
    bits = (bits << 1) | (left & 1);
  }

  return bits;
});

const at = (values: Float64Array, index: number): number => values[index] ?? 0;

/** An in-place radix-2 FFT of `WINDOW` complex values already in bit-reversed order. */
const transform = (re: Float64Array, im: Float64Array): void => {
  for (let size = 2; size <= WINDOW; size <<= 1) {
    const half = size >> 1;
    const stride = WINDOW / size;

    for (let start = 0; start < WINDOW; start += size) {
      for (let offset = 0; offset < half; offset++) {
        const a = start + offset;
        const b = a + half;
        const c = at(cosines, offset * stride);
        const s = at(sines, offset * stride);
        const real = at(re, b) * c + at(im, b) * s;
        const imaginary = at(im, b) * c - at(re, b) * s;

        re[b] = at(re, a) - real;
        im[b] = at(im, a) - imaginary;
        re[a] = at(re, a) + real;
        im[a] = at(im, a) + imaginary;
      }
    }
  }
};

/**
 * The raw value of one frame of interleaved 16-bit middle and side samples. One complex FFT
 * measures both: the middle as its real part, the side as its imaginary part.
 */
const measure = (view: DataView, offset: number, re: Float64Array, im: Float64Array): number => {
  for (let index = 0; index < WINDOW; index++) {
    const from = reversed[index] ?? 0;
    const weight = at(hann, from) / 32_768;
    const sample = offset + from * CHANNELS * 2;

    re[index] = view.getInt16(sample, true) * weight;
    im[index] = view.getInt16(sample + 2, true) * weight;
  }

  transform(re, im);

  let loudness = 0;

  for (let band = 0; band + 1 < BANDS.length; band++) {
    let middle = 0;
    let side = 0;
    const first = BANDS[band] ?? 0;
    const end = BANDS[band + 1] ?? 0;

    for (let bin = first; bin < end; bin++) {
      const mirror = WINDOW - bin;
      const evenReal = at(re, bin) + at(re, mirror);
      const evenImaginary = at(im, bin) - at(im, mirror);
      const oddReal = at(im, bin) + at(im, mirror);
      const oddImaginary = at(re, mirror) - at(re, bin);

      middle += evenReal * evenReal + evenImaginary * evenImaginary;
      side += oddReal * oddReal + oddImaginary * oddImaginary;
    }

    const width = 4 * (end - first);

    loudness += Math.log(middle / width + FLOOR) - SIDE_WEIGHT * Math.log(side / width + FLOOR);
  }

  return loudness / (BANDS.length - 1);
};

/** `values` averaged over `reach` frames on either side. */
const averaged = (values: Float64Array, reach: number): Float64Array => {
  const sums = new Float64Array(values.length + 1);

  for (let index = 0; index < values.length; index++) {
    sums[index + 1] = at(sums, index) + at(values, index);
  }

  return values.map((_, index) => {
    const first = Math.max(0, index - reach);
    const end = Math.min(values.length, index + reach + 1);

    return (at(sums, end) - at(sums, first)) / (end - first);
  });
};

/** Values 50 times a second against the seconds around each, in deviations, held to `CLIP`. */
const relative = (raw: Float64Array): Float64Array => {
  const smooth = averaged(raw, SMOOTH_FRAMES);
  const around = averaged(smooth, AROUND_FRAMES);
  const values = smooth.map((value, index) => value - at(around, index));
  let squares = 0;

  for (const value of values) squares += value * value;

  const deviation = Math.sqrt(squares / Math.max(1, values.length));

  return deviation < 1e-6
    ? values.fill(0)
    : values.map((value) => Math.max(-CLIP, Math.min(CLIP, value / deviation)));
};

/**
 * Another subtitle track's lines as activity: where a track already timed for the file shows a
 * line, a voice is speaking, whatever its language.
 */
export const activityOfLines = (lines: ReadonlyArray<Line>, durationMs: number): Float64Array => {
  const spoken = new Float64Array(Math.min(MAX_FRAMES, Math.ceil(durationMs / FRAME_MS)));

  for (const { startMs, endMs } of lines) {
    spoken.fill(1, Math.round(startMs / FRAME_MS), Math.round(endMs / FRAME_MS));
  }

  return relative(spoken);
};

/** Measures decoded audio as it arrives, holding one window of samples and one number a frame. */
const meter = () => {
  const re = new Float64Array(WINDOW);
  const im = new Float64Array(WINDOW);
  let raw = new Float64Array(4096);
  let frames = 0;
  let rest = new Uint8Array(0);

  return {
    /** Takes the next bytes; false once the audio is longer than `MAX_FRAMES`. */
    add: (piece: Uint8Array): boolean => {
      const bytes = new Uint8Array(rest.length + piece.length);

      bytes.set(rest);
      bytes.set(piece, rest.length);

      const view = new DataView(bytes.buffer);
      let offset = 0;

      for (; offset + FRAME_BYTES <= bytes.length; offset += HOP_BYTES) {
        if (frames === MAX_FRAMES) return false;

        if (frames === raw.length) {
          const grown = new Float64Array(raw.length * 2);

          grown.set(raw);
          raw = grown;
        }

        raw[frames] = measure(view, offset, re, im);
        frames += 1;
      }

      rest = bytes.slice(offset);

      return true;
    },
    values: (): Float64Array => relative(raw.subarray(0, frames)),
  };
};

const NON_PRIMARY_AUDIO_TITLE = /\b(?:commentary|description|descriptive|narration|director)\b/iu;

/** Primary audio stream index for vocal alignment, skipping commentary/narration when possible. */
export const pickPrimaryAudioIndex = (
  audio: ReadonlyArray<{
    readonly index: number;
    readonly default: boolean;
    readonly title?: string | null | undefined;
  }>,
): number | undefined => {
  const ranked = audio.toSorted(
    (a, b) =>
      Number(NON_PRIMARY_AUDIO_TITLE.test(a.title ?? "")) -
        Number(NON_PRIMARY_AUDIO_TITLE.test(b.title ?? "")) ||
      Number(b.default) - Number(a.default),
  );

  return ranked[0]?.index;
};

export interface ReadActivityOptions {
  readonly audioStreamIndex?: number | undefined;
  readonly startSeconds?: number | undefined;
}

/**
 * Reads the primary audio track of the file at `path` through once, at the lowest CPU priority, and
 * measures it as it is decoded: about 3 MiB of numbers for a two-hour film, and a few
 * milliseconds of this process's time for each piece ffmpeg writes. When `startSeconds` is given,
 * times count from the container's first frame (preserving any leading gap before the audio stream
 * on MPEG-TS/MPEG-PS containers); otherwise they count from the audio stream's start.
 */
export const readActivity = Effect.fn("Sync.readActivity")(
  function* (path: string, options: ReadActivityOptions = {}) {
    const tools = yield* MediaTools.Service;
    const { audioStreamIndex, startSeconds } = options;
    const alignToContainer = startSeconds !== undefined && Number.isFinite(startSeconds);

    const filterGraph = alignToContainer
      ? `asetpts=PTS-${startSeconds.toFixed(6)}/TB,aresample=${String(RATE)}:ochl=stereo:async=1:first_pts=0,pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0-0.5*c1`
      : `aresample=${String(RATE)}:ochl=stereo:async=1:first_pts=0,pan=stereo|c0=0.5*c0+0.5*c1|c1=0.5*c0-0.5*c1`;

    const running = yield* tools.startFfmpegPiped(
      [
        "-nostdin",
        "-v",
        "error",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-protocol_whitelist",
        "file",
        ...(alignToContainer ? ["-copyts"] : []),
        "-i",
        path,
        "-map",
        audioStreamIndex === undefined ? "0:a:0" : `0:${String(audioStreamIndex)}`,
        "-af",
        filterGraph,
        "-f",
        "s16le",
        "pipe:3",
      ],
      undefined,
      { background: true },
    );

    const audio = meter();

    yield* Stream.fromAsyncIterable(
      running.output,
      (cause) => new ActivityUnavailable({ cause }),
    ).pipe(
      Stream.runForEach((piece) =>
        audio.add(piece)
          ? Effect.void
          : Effect.fail(new ActivityUnavailable({ cause: new Error("The audio is too long") })),
      ),
    );

    yield* running.exit;

    return audio.values();
  },
  Effect.scoped,
  Effect.catchTag("MediaToolFailed", (cause) => Effect.fail(new ActivityUnavailable({ cause }))),
);
