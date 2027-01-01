import { Schema } from "effect";

import {
  TIMING_OFFSET_MAX_MS,
  TIMING_OFFSET_MIN_MS,
  TIMING_RATE_SCALE_MAX,
  TIMING_RATE_SCALE_MIN,
  timingTransformSources,
} from "../timing-transform";

/** Provenance of a non-destructive subtitle or lyric timing transform. */
export const TimingTransformSource = Schema.Literals(timingTransformSources);

/** Provenance of a non-destructive timing transform. */
export type TimingTransformSource = typeof TimingTransformSource.Type;

/** Offset in whole milliseconds within `[-120000, 120000]`. */
export const TimingOffsetMs = Schema.Int.check(
  Schema.isBetween({ minimum: TIMING_OFFSET_MIN_MS, maximum: TIMING_OFFSET_MAX_MS }),
);

/** Playback rate multiplier within `[0.9, 1.1]`. */
export const TimingRateScale = Schema.Finite.check(
  Schema.isBetween({ minimum: TIMING_RATE_SCALE_MIN, maximum: TIMING_RATE_SCALE_MAX }),
);

/** Confidence score in `[0, 1]`. */
export const TimingConfidence = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** Non-destructive linear timeline transform stored on a subtitle track or lyric record. */
export const TimingTransform = Schema.Struct({
  offsetMs: TimingOffsetMs,
  rateScale: Schema.optionalKey(TimingRateScale),
  source: TimingTransformSource,
  confidence: Schema.optionalKey(TimingConfidence),
});

/** Non-destructive linear timeline transform. */
export interface TimingTransform extends Schema.Schema.Type<typeof TimingTransform> {}
