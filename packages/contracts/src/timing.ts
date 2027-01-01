/**
 * How a subtitle or lyric source's own times become times in the file that plays. The source is
 * never rewritten: a map is kept beside it and applied as it is delivered, so dropping the map
 * brings the source's own timing back.
 */

/**
 * One stretch of a source, from `fromMs` in the source's own time to the next piece. A time in it
 * plays at `time * rate + offsetMs`.
 */
export interface TimingPiece {
  readonly fromMs: number;
  readonly rate: number;
  readonly offsetMs: number;
}

/** Pieces in order of `fromMs`. The first also times what comes before it. */
export type TimingMap = ReadonlyArray<TimingPiece>;

/** The most pieces a map holds: each is a place where the source and the file were cut apart. */
export const MAX_TIMING_PIECES = 12;

/** The furthest a correction moves a source, in milliseconds. */
export const MAX_TIMING_OFFSET_MS = 300_000;

/** Bounds on the playback rate ratio of any single timing piece. */
export const MIN_TIMING_RATE = 0.8;

export const MAX_TIMING_RATE = 1.25;

/**
 * Checks that `map` satisfies the structural and numerical bounds required for persistence:
 * at most `MAX_TIMING_PIECES` entries, finite non-decreasing `fromMs >= 0`, `rate` in
 * `[MIN_TIMING_RATE, MAX_TIMING_RATE]`, and `|offsetMs| <= MAX_TIMING_OFFSET_MS`.
 */
export const isValidTimingMap = (map: TimingMap): boolean => {
  if (map.length > MAX_TIMING_PIECES) return false;

  let previousFromMs = 0;

  for (const piece of map) {
    if (
      !Number.isFinite(piece.fromMs) ||
      piece.fromMs < previousFromMs ||
      !Number.isFinite(piece.rate) ||
      piece.rate < MIN_TIMING_RATE ||
      piece.rate > MAX_TIMING_RATE ||
      !Number.isFinite(piece.offsetMs) ||
      Math.abs(piece.offsetMs) > MAX_TIMING_OFFSET_MS
    )
      return false;

    previousFromMs = piece.fromMs;
  }

  return true;
};

/**
 * The parameter a player adds to a subtitle's address when its timing changes, so it loads the
 * subtitle again. Its value names the timing; the server answers with the one the core has now.
 */
export const SUBTITLE_TIMING_PARAM = "timing";

/** The piece that times what starts at `ms` in the source. */
export const timingPieceAt = (map: TimingMap, ms: number): TimingPiece | undefined =>
  map.findLast((piece) => piece.fromMs <= ms) ?? map[0];

/** `ms` of the source in the file's time by `piece`, in whole milliseconds and never below 0. */
export const retimed = (piece: TimingPiece | undefined, ms: number): number =>
  piece === undefined ? ms : Math.max(0, Math.round(ms * piece.rate + piece.offsetMs));
