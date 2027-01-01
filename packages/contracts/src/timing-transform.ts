/**
 * Shared constants, validation, and deterministic timestamp transformation for non-destructive
 * subtitle and lyric timeline transforms. Kept free of Effect imports so Convex functions and
 * Effect services share one definition.
 */

/** Minimum allowed timeline offset in milliseconds (-2 minutes). */
export const TIMING_OFFSET_MIN_MS = -120_000;

/** Maximum allowed timeline offset in milliseconds (+2 minutes). */
export const TIMING_OFFSET_MAX_MS = 120_000;

/** Minimum allowed timeline playback rate scale. */
export const TIMING_RATE_SCALE_MIN = 0.9;

/** Maximum allowed timeline playback rate scale. */
export const TIMING_RATE_SCALE_MAX = 1.1;

/** Default timeline playback rate scale when omitted. */
export const TIMING_DEFAULT_RATE_SCALE = 1;

/** Provenance of a persisted timeline transform. */
export const timingTransformSources = ["auto-reference", "auto-audio", "manual"] as const;

/** Provenance of a persisted timeline transform. */
export type TimingTransformSource = (typeof timingTransformSources)[number];

/**
 * A non-destructive linear transform mapping a source timestamp `t` (ms) to
 * `Math.max(0, Math.round(t * (rateScale ?? 1) + offsetMs))`.
 */
export interface TimingTransform {
  readonly offsetMs: number;
  readonly rateScale?: number;
  readonly source: TimingTransformSource;
  readonly confidence?: number;
}

/** Whether `transform` leaves every timestamp unchanged. */
export const isIdentityTimingTransform = (
  transform: Pick<TimingTransform, "offsetMs" | "rateScale"> | undefined,
): boolean =>
  transform === undefined ||
  (transform.offsetMs === 0 && (transform.rateScale ?? TIMING_DEFAULT_RATE_SCALE) === 1);

/**
 * Stable cache key suffix for `transform`, or empty string when `transform` is the identity.
 * Incorporates both `offsetMs` and `rateScale` so cache entries invalidate whenever either changes.
 */
export const timingTransformCacheKey = (
  transform: Pick<TimingTransform, "offsetMs" | "rateScale"> | undefined,
): string => {
  if (isIdentityTimingTransform(transform) || transform === undefined) return "";

  const rateScale = transform.rateScale ?? TIMING_DEFAULT_RATE_SCALE;
  const normalizedRate = rateScale === 1 ? "1" : Number(rateScale.toFixed(6)).toString();

  return `t:${String(Math.round(transform.offsetMs))}:${normalizedRate}`;
};

/**
 * Applies `transform` to a non-negative timestamp in milliseconds, clamping negative results to 0.
 */
export const transformTimeMs = (
  ms: number,
  transform: Pick<TimingTransform, "offsetMs" | "rateScale"> | undefined,
): number => {
  if (isIdentityTimingTransform(transform) || transform === undefined) return ms;

  const rateScale = transform.rateScale ?? TIMING_DEFAULT_RATE_SCALE;

  return Math.max(0, Math.round(ms * rateScale + transform.offsetMs));
};

/**
 * Validates every bound of a `TimingTransform`. Returns a human-readable problem message when
 * invalid, or `null` when valid.
 */
export const timingTransformProblem = (transform: TimingTransform): string | null => {
  if (
    !Number.isSafeInteger(transform.offsetMs) ||
    transform.offsetMs < TIMING_OFFSET_MIN_MS ||
    transform.offsetMs > TIMING_OFFSET_MAX_MS
  ) {
    return `offsetMs must be an integer between ${String(TIMING_OFFSET_MIN_MS)} and ${String(TIMING_OFFSET_MAX_MS)}`;
  }

  if (
    transform.rateScale !== undefined &&
    (!Number.isFinite(transform.rateScale) ||
      transform.rateScale < TIMING_RATE_SCALE_MIN ||
      transform.rateScale > TIMING_RATE_SCALE_MAX)
  ) {
    return `rateScale must be between ${String(TIMING_RATE_SCALE_MIN)} and ${String(TIMING_RATE_SCALE_MAX)}`;
  }

  if (
    transform.confidence !== undefined &&
    (!Number.isFinite(transform.confidence) || transform.confidence < 0 || transform.confidence > 1)
  ) {
    return "confidence must be between 0 and 1";
  }

  if (!timingTransformSources.includes(transform.source)) {
    return `unknown timing source: ${transform.source}`;
  }

  return null;
};

/** A timed word inside a synced lyric line. */
export interface TimedLyricWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number | null;
}

/** A timed line inside a synced lyric set. */
export interface TimedLyricLine<Word extends TimedLyricWord = TimedLyricWord> {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly words: ReadonlyArray<Word> | null;
  readonly voice: string | null;
}

/**
 * Applies `transform` to every line and word timestamp in `lines`, preserving null `endMs` values
 * and guaranteeing `endMs >= startMs` even when negative timestamps clamp to 0.
 */
export const applyLyricTimingTransform = <
  Word extends TimedLyricWord,
  Line extends TimedLyricLine<Word>,
>(
  lines: ReadonlyArray<Line>,
  transform: Pick<TimingTransform, "offsetMs" | "rateScale"> | undefined,
): Array<Line> => {
  if (isIdentityTimingTransform(transform) || transform === undefined) return [...lines];

  return lines.map((line) => {
    const startMs = transformTimeMs(line.startMs, transform);

    const endMs =
      line.endMs === null ? null : Math.max(startMs, transformTimeMs(line.endMs, transform));

    const words =
      line.words === null
        ? null
        : line.words.map((word) => {
            const wordStart = transformTimeMs(word.startMs, transform);

            const wordEnd =
              word.endMs === null
                ? null
                : Math.max(wordStart, transformTimeMs(word.endMs, transform));

            return { ...word, startMs: wordStart, endMs: wordEnd };
          });

    return { ...line, startMs, endMs, words };
  });
};
