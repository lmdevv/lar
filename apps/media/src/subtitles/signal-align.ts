/**
 * Pure-TypeScript DSP alignment core shared by movie subtitle auto-sync and music lyrics
 * auto-sync. Uses radix-2 FFT normalized cross-correlation for O(N log N) shift estimation,
 * cinema/broadcast framerate ratio search for linear drift, and alass-style dynamic programming
 * for mid-file cuts, gated by peak prominence and baseline comparison.
 */

/** A half-open speech or vocal activity interval on a media timeline, in milliseconds. */
export interface ActivityInterval {
  readonly startMs: number;
  readonly endMs: number;
}

/** One piecewise offset segment when alignment detects a mid-file cut or insertion. */
export interface AlignmentSplit {
  readonly fromMs: number;
  readonly offsetMs: number;
}

/** Outcome classification after confidence gating. */
type AlignmentStatus = "aligned" | "already-synced" | "skipped-low-confidence";

/** Geometric model selected for the alignment. */
type AlignmentTransform = "offset" | "affine" | "piecewise" | "none";

/** Complete output of the pure-TS signal aligner. */
export interface AlignmentResult {
  readonly status: AlignmentStatus;
  readonly transform: AlignmentTransform;
  readonly offsetMs: number;
  readonly rateScale: number;
  readonly splits: ReadonlyArray<AlignmentSplit>;
  readonly confidence: number;
  readonly baselineScore: number;
  readonly alignedScore: number;
}

/** Tuning knobs for confidence gating, framerate search, and split detection. */
export interface AlignOptions {
  readonly stepMs?: number;
  readonly maxOffsetMs?: number;
  readonly minApplyOffsetMs?: number;
  readonly minAlignedScore?: number;
  readonly minZScore?: number;
  readonly minImprovement?: number;
  readonly minCues?: number;
  readonly allowRateSearch?: boolean;
  readonly framerateRatios?: ReadonlyArray<number>;
  readonly allowSplits?: boolean;
  readonly splitPenalty?: number;
  readonly minSplitImprovement?: number;
  readonly minSegmentCues?: number;
}

/** Standard cinema and broadcast framerate conversion ratios for `t' = a * t + b`. */
export const FRAMERATE_RATIOS: ReadonlyArray<number> = [
  1,
  25 / (24_000 / 1001),
  24_000 / 1001 / 25,
  24 / (24_000 / 1001),
  24_000 / 1001 / 24,
  25 / 24,
  24 / 25,
];

const DEFAULT_STEP_MS = 20;

const DEFAULT_MAX_OFFSET_MS = 120_000;

const DEFAULT_MIN_APPLY_OFFSET_MS = 120;

const DEFAULT_MIN_ALIGNED_SCORE = 0.22;

const DEFAULT_MIN_Z_SCORE = 3.8;

const DEFAULT_MIN_IMPROVEMENT = 0.05;

const DEFAULT_MIN_CUES = 4;

const DEFAULT_SPLIT_PENALTY = 0.1;

const DEFAULT_MIN_SPLIT_IMPROVEMENT = 0.08;

const DEFAULT_MIN_SEGMENT_CUES = 3;

const MAX_PIECEWISE_SEGMENTS = 5;

const MAX_FFT_BASE_BINS = 240_000;

const MAX_FFT_SIZE = 1_048_576;

const RATE_WIN_ADDITIVE_MARGIN = 0.04;

const RATE_WIN_RELATIVE_FACTOR = 1.08;

const MIN_SPLIT_DELTA_MS = 300;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const roundScore = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 10_000) / 10_000 : 0;

/** Smallest power of two greater than or equal to `n`, bounded to `MAX_FFT_SIZE`. */
export const nextPow2 = (n: number): number => {
  if (!Number.isFinite(n) || n <= 1) return 1;

  const target = Math.min(n, MAX_FFT_SIZE);
  let size = 1;

  while (size < target && size < MAX_FFT_SIZE) size *= 2;

  return size;
};

/**
 * Iterative radix-2 Cooley-Tukey FFT in place over `re` and `im` (whose lengths must be equal
 * powers of two). When `inverse` is true, computes the inverse DFT scaled by `1 / n`.
 */
export const fftInPlace = (re: Float64Array, im: Float64Array, inverse: boolean): void => {
  const n = re.length;

  if (n <= 1) return;

  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;

    while ((j & bit) !== 0) {
      j ^= bit;
      bit >>= 1;
    }

    j ^= bit;

    if (i < j) {
      const tmpRe = re[i] ?? 0;
      const tmpIm = im[i] ?? 0;

      re[i] = re[j] ?? 0;
      im[i] = im[j] ?? 0;
      re[j] = tmpRe;
      im[j] = tmpIm;
    }
  }

  const sign = inverse ? 1 : -1;

  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const angle = (sign * 2 * Math.PI) / len;
    const wLenRe = Math.cos(angle);
    const wLenIm = Math.sin(angle);

    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;

      for (let j = 0; j < half; j += 1) {
        const even = i + j;
        const odd = even + half;
        const uRe = re[even] ?? 0;
        const uIm = im[even] ?? 0;
        const oRe = re[odd] ?? 0;
        const oIm = im[odd] ?? 0;
        const vRe = oRe * wRe - oIm * wIm;
        const vIm = oRe * wIm + oIm * wRe;

        re[even] = uRe + vRe;
        im[even] = uIm + vIm;
        re[odd] = uRe - vRe;
        im[odd] = uIm - vIm;

        const nextWRe = wRe * wLenRe - wIm * wLenIm;

        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }

  if (inverse) {
    const inv = 1 / n;

    for (let i = 0; i < n; i += 1) {
      re[i] = (re[i] ?? 0) * inv;
      im[i] = (im[i] ?? 0) * inv;
    }
  }
};

const resolveSplitOffset = (
  timeMs: number,
  offsetMs: number,
  splits: ReadonlyArray<AlignmentSplit>,
): number => {
  if (splits.length === 0) return offsetMs;

  let activeOffset = splits[0]?.offsetMs ?? offsetMs;

  for (const split of splits) {
    if (timeMs >= split.fromMs) activeOffset = split.offsetMs;
    else break;
  }

  return activeOffset;
};

/** Maps a timestamp on the query timeline through an affine or piecewise alignment result. */
export const applyAlignmentTime = (
  timeMs: number,
  rateScale: number,
  offsetMs: number,
  splits: ReadonlyArray<AlignmentSplit>,
): number => {
  const activeOffset = resolveSplitOffset(timeMs, offsetMs, splits);

  return Math.round(timeMs * rateScale + activeOffset);
};

/** Result of mapping one activity interval through an affine or piecewise alignment. */
export interface AlignedInterval extends ActivityInterval {
  readonly segmentOffsetMs: number;
}

/**
 * Maps an interval `[startMs, endMs]` using a single segment offset chosen at the cue midpoint
 * and scales duration by `rateScale`, preventing cues that straddle a piecewise split from
 * stretching or collapsing.
 */
export const applyAlignmentInterval = (
  startMs: number,
  endMs: number,
  rateScale: number,
  offsetMs: number,
  splits: ReadonlyArray<AlignmentSplit>,
): AlignedInterval => {
  const anchorMs = startMs + (endMs - startMs) / 2;
  const segmentOffsetMs = resolveSplitOffset(anchorMs, offsetMs, splits);
  const mappedStart = Math.round(startMs * rateScale + segmentOffsetMs);
  const scaledDuration = Math.max(1, Math.round((endMs - startMs) * rateScale));

  return {
    startMs: mappedStart,
    endMs: mappedStart + scaledDuration,
    segmentOffsetMs,
  };
};

/** Rasterizes activity intervals onto a fixed-step `[0, 1]` activity vector. */
const rasterizeIntervals = (
  intervals: ReadonlyArray<ActivityInterval>,
  lengthBins: number,
  stepMs: number,
  rateScale = 1,
  offsetMs = 0,
  splits: ReadonlyArray<AlignmentSplit> = [],
): Float64Array => {
  const signal = new Float64Array(lengthBins);

  for (const interval of intervals) {
    const mapped = applyAlignmentInterval(
      interval.startMs,
      interval.endMs,
      rateScale,
      offsetMs,
      splits,
    );

    if (mapped.endMs <= 0 || mapped.startMs >= lengthBins * stepMs) continue;

    const startBin = clamp(Math.floor(mapped.startMs / stepMs), 0, lengthBins - 1);
    const endBin = clamp(Math.ceil(mapped.endMs / stepMs), startBin + 1, lengthBins);

    for (let i = startBin; i < endBin; i += 1) signal[i] = 1;
  }

  return signal;
};

const downsampleBy = (signal: Float64Array, factor: number): Float64Array => {
  if (factor <= 1) return signal;

  const length = Math.ceil(signal.length / factor);
  const out = new Float64Array(length);

  for (let i = 0; i < length; i += 1) {
    const start = i * factor;
    const end = Math.min(signal.length, start + factor);
    let sum = 0;

    for (let j = start; j < end; j += 1) sum += signal[j] ?? 0;

    out[i] = sum / Math.max(1, end - start);
  }

  return out;
};

interface CenteredSignal {
  readonly centered: Float64Array;
  readonly norm: number;
  readonly activeFraction: number;
}

const centerSignal = (signal: Float64Array): CenteredSignal => {
  const n = signal.length;

  if (n === 0) return { centered: new Float64Array(0), norm: 0, activeFraction: 0 };

  let sum = 0;
  let active = 0;

  for (let i = 0; i < n; i += 1) {
    const v = signal[i] ?? 0;

    sum += v;

    if (v > 0.15) active += 1;
  }

  const mean = sum / n;
  const centered = new Float64Array(n);
  let energy = 0;

  for (let i = 0; i < n; i += 1) {
    const d = (signal[i] ?? 0) - mean;

    centered[i] = d;
    energy += d * d;
  }

  return { centered, norm: Math.sqrt(energy), activeFraction: active / n };
};

interface PreparedReference {
  readonly centered: Float64Array;
  readonly norm: number;
  readonly activeFraction: number;
  readonly fftSize: number;
  readonly fftRe: Float64Array;
  readonly fftIm: Float64Array;
  readonly prefix: Float64Array;
  readonly stepMs: number;
}

const prepareReference = (
  signal: Float64Array,
  stepMs: number,
  maxQueryBins: number,
): PreparedReference => {
  const { centered, norm, activeFraction } = centerSignal(signal);
  const fftSize = nextPow2(Math.max(2, signal.length + maxQueryBins));
  const fftRe = new Float64Array(fftSize);
  const fftIm = new Float64Array(fftSize);

  fftRe.set(centered, 0);
  fftInPlace(fftRe, fftIm, false);

  const prefix = new Float64Array(centered.length + 1);

  for (let i = 0; i < centered.length; i += 1) {
    prefix[i + 1] = (prefix[i] ?? 0) + (centered[i] ?? 0);
  }

  return { centered, norm, activeFraction, fftSize, fftRe, fftIm, prefix, stepMs };
};

interface CorrelationPeak {
  readonly lagBins: number;
  readonly offsetMs: number;
  readonly bestScore: number;
  readonly zeroScore: number;
  readonly zScore: number;
  readonly secondPeak: number;
  readonly offPeakMean: number;
  readonly offPeakStd: number;
}

const correlateQuery = (
  ref: PreparedReference,
  querySignal: Float64Array,
  maxLagBins: number,
): CorrelationPeak | undefined => {
  const { centered: qCentered, norm: qNorm } = centerSignal(querySignal);

  if (ref.norm <= 1e-9 || qNorm <= 1e-9) return undefined;

  const { fftSize } = ref;
  const qRe = new Float64Array(fftSize);
  const qIm = new Float64Array(fftSize);

  qRe.set(qCentered, 0);
  fftInPlace(qRe, qIm, false);

  const prodRe = new Float64Array(fftSize);
  const prodIm = new Float64Array(fftSize);

  for (let k = 0; k < fftSize; k += 1) {
    const rRe = ref.fftRe[k] ?? 0;
    const rIm = ref.fftIm[k] ?? 0;
    const bRe = qRe[k] ?? 0;
    const bIm = qIm[k] ?? 0;

    // Cross-correlation: IFFT(FFT(ref) * conj(FFT(query)))[lag] = sum_n ref[n + lag] * query[n].
    prodRe[k] = rRe * bRe + rIm * bIm;
    prodIm[k] = rIm * bRe - rRe * bIm;
  }

  fftInPlace(prodRe, prodIm, true);

  const invDenom = 1 / (ref.norm * qNorm);

  const maxPosLag = Math.max(
    1,
    Math.min(maxLagBins, Math.floor(ref.centered.length * 0.95), fftSize - querySignal.length - 1),
  );

  const maxNegLag = Math.max(
    1,
    Math.min(maxLagBins, Math.floor(querySignal.length * 0.95), fftSize - ref.centered.length - 1),
  );

  const scoreAt = (lag: number): number => {
    const idx = lag >= 0 ? lag : fftSize + lag;

    return (prodRe[idx] ?? 0) * invDenom;
  };

  let bestLag = 0;
  let bestScore = -Infinity;

  for (let lag = -maxNegLag; lag <= maxPosLag; lag += 1) {
    const score = scoreAt(lag);

    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }

  const zeroScore = scoreAt(0);

  let refinedLag = bestLag;

  if (bestLag > -maxNegLag && bestLag < maxPosLag) {
    const left = scoreAt(bestLag - 1);
    const right = scoreAt(bestLag + 1);
    const denom = left - 2 * bestScore + right;

    if (denom < -1e-12) {
      refinedLag = bestLag + clamp((0.5 * (left - right)) / denom, -0.5, 0.5);
    }
  }

  // Exclude the main correlation lobe (±2.5 s for typical phrase widths, capped to 1/6 of the
  // search span) so peak shoulders do not inflate the off-peak background standard deviation.
  const guardBins = Math.max(
    2,
    Math.min(Math.floor((maxPosLag + maxNegLag) / 6), Math.round(2500 / ref.stepMs)),
  );

  let bgCount = 0;
  let bgSum = 0;
  let bgSqSum = 0;
  let secondPeak = -Infinity;

  for (let lag = -maxNegLag; lag <= maxPosLag; lag += 1) {
    if (Math.abs(lag - bestLag) <= guardBins) continue;

    const score = scoreAt(lag);

    bgCount += 1;
    bgSum += score;
    bgSqSum += score * score;

    if (score > secondPeak) secondPeak = score;
  }

  if (bgCount < 4) {
    bgCount = 0;
    bgSum = 0;
    bgSqSum = 0;
    secondPeak = -Infinity;

    for (let lag = -maxNegLag; lag <= maxPosLag; lag += 1) {
      if (lag === bestLag) continue;

      const score = scoreAt(lag);

      bgCount += 1;
      bgSum += score;
      bgSqSum += score * score;

      if (score > secondPeak) secondPeak = score;
    }
  }

  const offPeakMean = bgCount > 0 ? bgSum / bgCount : 0;

  const variance = bgCount > 0 ? Math.max(0, bgSqSum / bgCount - offPeakMean * offPeakMean) : 0;

  const offPeakStd = Math.sqrt(variance);
  const zScore = (bestScore - offPeakMean) / Math.max(offPeakStd, 1e-6);

  return {
    lagBins: bestLag,
    offsetMs: Math.round(refinedLag * ref.stepMs),
    bestScore,
    zeroScore,
    zScore,
    secondPeak: Number.isFinite(secondPeak) ? secondPeak : offPeakMean,
    offPeakMean,
    offPeakStd,
  };
};

const directNormalizedScore = (ref: PreparedReference, querySignal: Float64Array): number => {
  const { centered: qCentered, norm: qNorm } = centerSignal(querySignal);

  if (ref.norm <= 1e-9 || qNorm <= 1e-9) return 0;

  const len = Math.min(ref.centered.length, qCentered.length);
  let dot = 0;

  for (let i = 0; i < len; i += 1) {
    dot += (ref.centered[i] ?? 0) * (qCentered[i] ?? 0);
  }

  return dot / (ref.norm * qNorm);
};

interface CandidateOffset {
  readonly offsetMs: number;
  readonly score: number;
}

const clusterOffsets = (candidates: ReadonlyArray<CandidateOffset>): ReadonlyArray<number> => {
  const ordered = candidates.toSorted((a, b) => b.score - a.score);
  const kept: Array<number> = [];

  for (const candidate of ordered) {
    if (kept.some((existing) => Math.abs(existing - candidate.offsetMs) <= 120)) continue;

    kept.push(candidate.offsetMs);

    if (kept.length >= 12) break;
  }

  return kept;
};

interface PiecewiseCandidate {
  readonly splits: ReadonlyArray<AlignmentSplit>;
  readonly score: number;
}

/**
 * Alass-style dynamic programming over cues and candidate offsets. Uses prefix sums over the
 * mean-centered reference so each cue evaluation is O(1) on the same normalized correlation scale.
 */
const solvePiecewiseSplits = (
  ref: PreparedReference,
  cues: ReadonlyArray<ActivityInterval>,
  rateScale: number,
  globalOffsetMs: number,
  maxLagBins: number,
  queryGridBins: number,
  splitPenalty: number,
  minSegmentCues: number,
): PiecewiseCandidate | undefined => {
  const n = cues.length;

  if (n < Math.max(minSegmentCues * 2, 8)) return undefined;

  const chunkCount = Math.min(8, Math.max(4, Math.floor(n / Math.max(minSegmentCues, 4))));
  const chunkSize = Math.floor(n / chunkCount);

  if (chunkSize < minSegmentCues) return undefined;

  const rawCandidates: Array<CandidateOffset> = [
    { offsetMs: globalOffsetMs, score: 1 },
    { offsetMs: 0, score: 0.5 },
  ];

  let foundDivergence = false;

  const probeChunk = (slice: ReadonlyArray<ActivityInterval>): boolean => {
    const chunkSignal = rasterizeIntervals(slice, queryGridBins, ref.stepMs, rateScale, 0);
    const peak = correlateQuery(ref, chunkSignal, maxLagBins);

    if (peak === undefined || peak.bestScore < 0.16 || peak.zScore < 3.2) return false;

    rawCandidates.push({ offsetMs: peak.offsetMs, score: peak.bestScore });

    return Math.abs(peak.offsetMs - globalOffsetMs) >= 250;
  };

  for (let c = 0; c < chunkCount; c += 1) {
    const start = c * chunkSize;
    const end = c === chunkCount - 1 ? n : start + chunkSize;

    if (probeChunk(cues.slice(start, end))) foundDivergence = true;
  }

  // Also probe half-shifted overlapping chunks so a cut inside one boundary still leaves clean halves.
  const halfShift = Math.floor(chunkSize / 2);

  for (let c = 0; c < chunkCount - 1; c += 1) {
    const start = c * chunkSize + halfShift;
    const end = Math.min(n, start + chunkSize);

    if (end - start >= minSegmentCues && probeChunk(cues.slice(start, end))) foundDivergence = true;
  }

  if (!foundDivergence) return undefined;

  const offsets = clusterOffsets(rawCandidates);

  if (offsets.length < 2) return undefined;

  const fullQuery = rasterizeIntervals(cues, queryGridBins, ref.stepMs, rateScale, 0);
  const { norm: fullQueryNorm } = centerSignal(fullQuery);

  if (ref.norm <= 1e-9 || fullQueryNorm <= 1e-9) return undefined;

  const invDenom = 1 / (ref.norm * fullQueryNorm);
  const k = offsets.length;
  const refLen = ref.centered.length;

  const cueScore = (cueIndex: number, offsetMs: number): number => {
    const cue = cues[cueIndex];

    if (cue === undefined) return 0;

    const startMs = cue.startMs * rateScale + offsetMs;
    const endMs = cue.endMs * rateScale + offsetMs;

    if (endMs <= 0 || startMs >= refLen * ref.stepMs) return -0.001;

    const startBin = clamp(Math.floor(startMs / ref.stepMs), 0, refLen - 1);
    const endBin = clamp(Math.ceil(endMs / ref.stepMs), startBin + 1, refLen);

    return ((ref.prefix[endBin] ?? 0) - (ref.prefix[startBin] ?? 0)) * invDenom;
  };

  let prevDp = new Float64Array(k);
  const backpointers = new Int32Array(n * k);

  for (let j = 0; j < k; j += 1) {
    prevDp[j] = cueScore(0, offsets[j] ?? 0);
    backpointers[j] = j;
  }

  for (let i = 1; i < n; i += 1) {
    let best1Idx = 0;
    let best1Val = -Infinity;
    let best2Idx = 0;
    let best2Val = -Infinity;

    for (let j = 0; j < k; j += 1) {
      const value = prevDp[j] ?? -Infinity;

      if (value > best1Val) {
        best2Val = best1Val;
        best2Idx = best1Idx;
        best1Val = value;
        best1Idx = j;
      } else if (value > best2Val) {
        best2Val = value;
        best2Idx = j;
      }
    }

    const nextDp = new Float64Array(k);

    for (let j = 0; j < k; j += 1) {
      const stayVal = prevDp[j] ?? -Infinity;
      const switchIdx = j === best1Idx ? best2Idx : best1Idx;
      const switchVal = (j === best1Idx ? best2Val : best1Val) - splitPenalty;
      const s = cueScore(i, offsets[j] ?? 0);

      if (switchVal > stayVal) {
        nextDp[j] = s + switchVal;
        backpointers[i * k + j] = switchIdx;
      } else {
        nextDp[j] = s + stayVal;
        backpointers[i * k + j] = j;
      }
    }

    prevDp = nextDp;
  }

  let bestFinalIdx = 0;
  let bestFinalVal = -Infinity;

  for (let j = 0; j < k; j += 1) {
    const val = prevDp[j] ?? -Infinity;

    if (val > bestFinalVal) {
      bestFinalVal = val;
      bestFinalIdx = j;
    }
  }

  const chosen = new Int32Array(n);
  let cursor = bestFinalIdx;

  for (let i = n - 1; i >= 0; i -= 1) {
    chosen[i] = cursor;
    cursor = backpointers[i * k + cursor] ?? cursor;
  }

  interface Run {
    startIdx: number;
    endIdx: number;
    offsetMs: number;
  }

  const runs: Array<Run> = [];

  for (let i = 0; i < n; i += 1) {
    const offsetMs = offsets[chosen[i] ?? 0] ?? globalOffsetMs;
    const prev = runs.at(-1);

    if (prev !== undefined && prev.offsetMs === offsetMs) {
      prev.endIdx = i;
    } else {
      runs.push({ startIdx: i, endIdx: i, offsetMs });
    }
  }

  // Absorb tiny runs into adjacent segments so single-cue noise cannot create splits.
  const compacted: Array<Run> = [];

  for (const run of runs) {
    const len = run.endIdx - run.startIdx + 1;
    const prev = compacted.at(-1);

    if (len < minSegmentCues && prev !== undefined) {
      prev.endIdx = run.endIdx;
    } else if (prev !== undefined && Math.abs(prev.offsetMs - run.offsetMs) < MIN_SPLIT_DELTA_MS) {
      prev.endIdx = run.endIdx;
    } else {
      compacted.push({ ...run });
    }
  }

  if (compacted.length >= 2) {
    const first = compacted[0];
    const second = compacted[1];

    if (
      first !== undefined &&
      second !== undefined &&
      first.endIdx - first.startIdx + 1 < minSegmentCues
    ) {
      second.startIdx = first.startIdx;
      compacted.shift();
    }
  }

  if (compacted.length < 2 || compacted.length > MAX_PIECEWISE_SEGMENTS) return undefined;

  // Verify each piecewise segment actually matches positive speech activity on average.
  for (const run of compacted) {
    let segSum = 0;
    let segBins = 0;

    for (let i = run.startIdx; i <= run.endIdx; i += 1) {
      const cue = cues[i];

      if (cue === undefined) continue;

      const startMs = cue.startMs * rateScale + run.offsetMs;
      const endMs = cue.endMs * rateScale + run.offsetMs;

      if (endMs <= 0 || startMs >= refLen * ref.stepMs) continue;

      const startBin = clamp(Math.floor(startMs / ref.stepMs), 0, refLen - 1);
      const endBin = clamp(Math.ceil(endMs / ref.stepMs), startBin + 1, refLen);

      segSum += (ref.prefix[endBin] ?? 0) - (ref.prefix[startBin] ?? 0);
      segBins += endBin - startBin;
    }

    if (segBins === 0 || segSum / segBins < 0.08) return undefined;
  }

  const splits: Array<AlignmentSplit> = compacted.map((run, index) => ({
    fromMs: index === 0 ? 0 : Math.max(0, Math.round(cues[run.startIdx]?.startMs ?? 0)),
    offsetMs: run.offsetMs,
  }));

  const piecewiseSignal = rasterizeIntervals(
    cues,
    ref.centered.length,
    ref.stepMs,
    rateScale,
    splits[0]?.offsetMs ?? globalOffsetMs,
    splits,
  );

  const score = directNormalizedScore(ref, piecewiseSignal);

  return { splits, score };
};

const skipped = (baselineScore: number, alignedScore: number): AlignmentResult => ({
  status: "skipped-low-confidence",
  transform: "none",
  offsetMs: 0,
  rateScale: 1,
  splits: [],
  confidence: 0,
  baselineScore: roundScore(baselineScore),
  alignedScore: roundScore(alignedScore),
});

/**
 * Aligns a sorted or unsorted sequence of query activity intervals against a reference activity
 * signal sampled at `stepMs`. Supports constant shift, cinema/broadcast framerate drift, and
 * piecewise mid-file cuts under explicit confidence gating.
 */
export const alignSignalToIntervals = (
  referenceSignal: Float64Array,
  referenceStepMs: number,
  rawQueryIntervals: ReadonlyArray<ActivityInterval>,
  options: AlignOptions = {},
): AlignmentResult => {
  const maxOffsetMs = options.maxOffsetMs ?? DEFAULT_MAX_OFFSET_MS;
  const minApplyOffsetMs = options.minApplyOffsetMs ?? DEFAULT_MIN_APPLY_OFFSET_MS;
  const minAlignedScore = options.minAlignedScore ?? DEFAULT_MIN_ALIGNED_SCORE;
  const minZScore = options.minZScore ?? DEFAULT_MIN_Z_SCORE;
  const minImprovement = options.minImprovement ?? DEFAULT_MIN_IMPROVEMENT;
  const minCues = options.minCues ?? DEFAULT_MIN_CUES;
  const allowRateSearch = options.allowRateSearch ?? true;
  const framerateRatios = options.framerateRatios ?? FRAMERATE_RATIOS;
  const allowSplits = options.allowSplits ?? true;
  const splitPenalty = options.splitPenalty ?? DEFAULT_SPLIT_PENALTY;
  const minSplitImprovement = options.minSplitImprovement ?? DEFAULT_MIN_SPLIT_IMPROVEMENT;
  const minSegmentCues = options.minSegmentCues ?? DEFAULT_MIN_SEGMENT_CUES;

  const validCues = rawQueryIntervals
    .filter(
      (cue) =>
        Number.isFinite(cue.startMs) && Number.isFinite(cue.endMs) && cue.endMs > cue.startMs,
    )
    .toSorted((a, b) => a.startMs - b.startMs);

  if (validCues.length < minCues || referenceSignal.length < 16 || referenceStepMs <= 0) {
    return skipped(0, 0);
  }

  const downsampleFactor =
    referenceSignal.length > MAX_FFT_BASE_BINS
      ? Math.ceil(referenceSignal.length / MAX_FFT_BASE_BINS)
      : 1;

  const effectiveStepMs = referenceStepMs * downsampleFactor;
  const effectiveRef = downsampleBy(referenceSignal, downsampleFactor);

  const maxLagBins = Math.min(
    MAX_FFT_BASE_BINS,
    Math.max(1, Math.round(maxOffsetMs / effectiveStepMs)),
  );

  const effectiveMaxOffsetMs = Math.min(maxOffsetMs, maxLagBins * effectiveStepMs);
  const refDurationMs = effectiveRef.length * effectiveStepMs;
  const positiveRates = framerateRatios.filter((r) => Number.isFinite(r) && r > 0);
  const minRate = allowRateSearch && positiveRates.length > 0 ? Math.min(1, ...positiveRates) : 1;
  const maxRate = allowRateSearch && positiveRates.length > 0 ? Math.max(1, ...positiveRates) : 1;
  const maxReachableQueryMs = (refDurationMs + effectiveMaxOffsetMs) / Math.max(minRate, 0.5);

  const cues = validCues.filter(
    (cue) => cue.startMs < maxReachableQueryMs && cue.endMs > -effectiveMaxOffsetMs,
  );

  if (cues.length < minCues) {
    return skipped(0, 0);
  }

  const firstCueMs = cues[0]?.startMs ?? 0;
  const lastCueMs = cues.at(-1)?.endMs ?? 0;
  const maxQueryGridBins = effectiveRef.length + maxLagBins;

  const queryGridBins = Math.min(
    maxQueryGridBins,
    Math.max(effectiveRef.length, Math.ceil((lastCueMs * maxRate) / effectiveStepMs) + 1),
  );

  const ref = prepareReference(effectiveRef, effectiveStepMs, queryGridBins);

  if (ref.norm <= 1e-9 || ref.activeFraction < 0.004 || ref.activeFraction > 0.985) {
    return skipped(0, 0);
  }

  const unitSignal = rasterizeIntervals(cues, queryGridBins, effectiveStepMs, 1, 0);
  const unitPeak = correlateQuery(ref, unitSignal, maxLagBins);

  if (unitPeak === undefined) return skipped(0, 0);

  const baselineScore = unitPeak.zeroScore;
  let bestRate = 1;
  let bestPeak = unitPeak;

  if (allowRateSearch && lastCueMs - firstCueMs >= 10_000) {
    let bestNonUnityRate = 1;
    let bestNonUnityPeak: CorrelationPeak | undefined;

    for (const rate of framerateRatios) {
      if (Math.abs(rate - 1) < 1e-6) continue;

      const scaledSignal = rasterizeIntervals(cues, queryGridBins, effectiveStepMs, rate, 0);
      const peak = correlateQuery(ref, scaledSignal, maxLagBins);

      if (peak === undefined) continue;

      if (bestNonUnityPeak === undefined || peak.bestScore > bestNonUnityPeak.bestScore) {
        bestNonUnityPeak = peak;
        bestNonUnityRate = rate;
      }
    }

    if (
      bestNonUnityPeak !== undefined &&
      bestNonUnityPeak.bestScore > unitPeak.bestScore + RATE_WIN_ADDITIVE_MARGIN &&
      bestNonUnityPeak.bestScore > unitPeak.bestScore * RATE_WIN_RELATIVE_FACTOR
    ) {
      bestRate = bestNonUnityRate;
      bestPeak = bestNonUnityPeak;
    }
  }

  let finalOffsetMs = clamp(bestPeak.offsetMs, -maxOffsetMs, maxOffsetMs);
  let finalScore = bestPeak.bestScore;
  let finalZScore = bestPeak.zScore;
  let finalSplits: ReadonlyArray<AlignmentSplit> = [];
  let transform: AlignmentTransform = Math.abs(bestRate - 1) < 1e-6 ? "offset" : "affine";

  if (allowSplits && lastCueMs - firstCueMs >= 20_000) {
    const piecewise = solvePiecewiseSplits(
      ref,
      cues,
      bestRate,
      finalOffsetMs,
      maxLagBins,
      queryGridBins,
      splitPenalty,
      minSegmentCues,
    );

    if (
      piecewise !== undefined &&
      piecewise.score >= finalScore + minSplitImprovement &&
      piecewise.score >= minAlignedScore + 0.08
    ) {
      finalSplits = piecewise.splits;
      finalOffsetMs = clamp(
        piecewise.splits[0]?.offsetMs ?? finalOffsetMs,
        -maxOffsetMs,
        maxOffsetMs,
      );
      finalScore = piecewise.score;
      finalZScore = (piecewise.score - bestPeak.offPeakMean) / Math.max(bestPeak.offPeakStd, 1e-6);
      transform = "piecewise";
    }
  }

  const hasProminentPeak = (score: number, z: number, secondPeak: number): boolean => {
    const margin = score - secondPeak;
    const minMargin = Math.max(0.08, score * 0.12);

    if (margin < minMargin) return false;

    return (
      z >= minZScore || (score >= Math.max(0.55, minAlignedScore * 2) && margin >= 0.15 && z >= 2.2)
    );
  };

  const prominenceFactor = Math.max(
    Math.min(1, finalZScore / 6),
    Math.min(1, Math.max(0, finalScore - bestPeak.secondPeak) / 0.35),
  );

  const confidence = roundScore(clamp(finalScore * prominenceFactor, 0, 1));

  const trivialTransform =
    transform === "offset" &&
    Math.abs(finalOffsetMs) < minApplyOffsetMs &&
    finalSplits.length === 0;

  if (trivialTransform) {
    if (
      baselineScore >= minAlignedScore &&
      hasProminentPeak(finalScore, finalZScore, bestPeak.secondPeak)
    ) {
      return {
        status: "already-synced",
        transform: "none",
        offsetMs: 0,
        rateScale: 1,
        splits: [],
        confidence,
        baselineScore: roundScore(baselineScore),
        alignedScore: roundScore(finalScore),
      };
    }

    return skipped(baselineScore, finalScore);
  }

  const improvement = finalScore - baselineScore;

  if (
    finalScore < minAlignedScore ||
    !hasProminentPeak(finalScore, finalZScore, bestPeak.secondPeak) ||
    improvement < minImprovement
  ) {
    const baselineZ = (baselineScore - unitPeak.offPeakMean) / Math.max(unitPeak.offPeakStd, 1e-6);

    if (
      baselineScore >= minAlignedScore &&
      baselineScore >= finalScore - minImprovement &&
      hasProminentPeak(baselineScore, baselineZ, unitPeak.secondPeak)
    ) {
      return {
        status: "already-synced",
        transform: "none",
        offsetMs: 0,
        rateScale: 1,
        splits: [],
        confidence: roundScore(clamp(baselineScore * Math.min(1, baselineZ / 6), 0, 1)),
        baselineScore: roundScore(baselineScore),
        alignedScore: roundScore(finalScore),
      };
    }

    return skipped(baselineScore, finalScore);
  }

  return {
    status: "aligned",
    transform,
    offsetMs: Math.round(finalOffsetMs),
    rateScale: bestRate,
    splits: finalSplits,
    confidence,
    baselineScore: roundScore(baselineScore),
    alignedScore: roundScore(finalScore),
  };
};

/**
 * Convenience wrapper that aligns `queryIntervals` against `referenceIntervals` (such as an
 * embedded subtitle track) on a shared fixed-step grid.
 */
export const alignIntervals = (
  referenceIntervals: ReadonlyArray<ActivityInterval>,
  queryIntervals: ReadonlyArray<ActivityInterval>,
  options: AlignOptions = {},
): AlignmentResult => {
  const stepMs = options.stepMs ?? DEFAULT_STEP_MS;

  if (stepMs <= 0) return skipped(0, 0);

  const validRef = referenceIntervals.filter(
    (cue) =>
      Number.isFinite(cue.startMs) &&
      Number.isFinite(cue.endMs) &&
      cue.endMs > cue.startMs &&
      cue.endMs > 0,
  );

  const maxRefEnd = validRef.reduce((max, cue) => Math.max(max, cue.endMs), 0);

  if (maxRefEnd <= 0) return skipped(0, 0);

  const rawBins = Math.ceil(maxRefEnd / stepMs) + 1;
  const downsampleFactor = rawBins > MAX_FFT_BASE_BINS ? Math.ceil(rawBins / MAX_FFT_BASE_BINS) : 1;
  const effectiveStepMs = stepMs * downsampleFactor;
  const lengthBins = Math.min(MAX_FFT_BASE_BINS, Math.ceil(maxRefEnd / effectiveStepMs) + 1);
  const refSignal = rasterizeIntervals(validRef, lengthBins, effectiveStepMs, 1, 0);

  return alignSignalToIntervals(refSignal, effectiveStepMs, queryIntervals, options);
};

/** Options for converting raw frame RMS + ZCR features into a `[0, 1]` speech/vocal activity vector. */
export interface ActivityEnvelopeOptions {
  readonly minZcr?: number;
  readonly maxZcr?: number;
  readonly smoothFrames?: number;
  readonly minDynamicRange?: number;
  readonly minActiveLogRms?: number;
}

/** Streaming s16le mono PCM accumulator that computes fixed-step RMS and ZCR without holding PCM in memory. */
export interface PcmActivityAccumulator {
  readonly push: (chunk: Uint8Array) => void;
  readonly frameCount: () => number;
  readonly finish: (options?: ActivityEnvelopeOptions) => Float64Array;
}

const percentile = (sorted: Float64Array, q: number): number => {
  if (sorted.length === 0) return -6;

  const idx = clamp(Math.floor(q * (sorted.length - 1)), 0, sorted.length - 1);

  return sorted[idx] ?? -6;
};

/**
 * Builds a bounded streaming accumulator for 16-bit signed little-endian mono PCM chunks. Each
 * complete `stepMs` window emits one RMS energy and zero-crossing-rate sample; `finish` applies
 * adaptive noise-floor normalization, ZCR speech/vocal weighting, and short temporal smoothing.
 */
export const createPcmActivityAccumulator = (
  sampleRate: number,
  stepMs: number,
  maxFrames: number,
): PcmActivityAccumulator => {
  const samplesPerFrame = Math.max(8, Math.round((sampleRate * stepMs) / 1000));
  const bytesPerFrame = samplesPerFrame * 2;
  const frameBuf = new Uint8Array(bytesPerFrame);
  let frameFill = 0;

  let capacity = 1024;
  let count = 0;
  let logRms = new Float64Array(capacity);
  let zcr = new Float64Array(capacity);

  const grow = (): void => {
    const nextCapacity = Math.min(maxFrames, capacity * 2);
    const nextLogRms = new Float64Array(nextCapacity);
    const nextZcr = new Float64Array(nextCapacity);

    nextLogRms.set(logRms.subarray(0, count));
    nextZcr.set(zcr.subarray(0, count));
    logRms = nextLogRms;
    zcr = nextZcr;
    capacity = nextCapacity;
  };

  const commitFrame = (): void => {
    if (count >= maxFrames) return;

    if (count >= capacity) grow();

    const view = new DataView(frameBuf.buffer, frameBuf.byteOffset, bytesPerFrame);
    let sumSq = 0;
    let crossings = 0;
    let prevSign = 0;

    for (let i = 0; i < samplesPerFrame; i += 1) {
      const sample = view.getInt16(i * 2, true) / 32_768;

      sumSq += sample * sample;
      const sign = sample >= 0 ? 1 : -1;

      if (i > 0 && sign !== prevSign) crossings += 1;

      prevSign = sign;
    }

    const rms = Math.sqrt(sumSq / samplesPerFrame);

    logRms[count] = Math.log10(rms + 1e-6);
    zcr[count] = crossings / Math.max(1, samplesPerFrame - 1);
    count += 1;
  };

  const push = (chunk: Uint8Array): void => {
    let offset = 0;

    while (offset < chunk.byteLength) {
      if (count >= maxFrames) break;

      const need = bytesPerFrame - frameFill;
      const take = Math.min(need, chunk.byteLength - offset);

      frameBuf.set(chunk.subarray(offset, offset + take), frameFill);
      frameFill += take;
      offset += take;

      if (frameFill === bytesPerFrame) {
        commitFrame();
        frameFill = 0;
      }
    }
  };

  const finish = (options: ActivityEnvelopeOptions = {}): Float64Array => {
    if (count === 0) return new Float64Array(0);

    const minZcr = options.minZcr ?? 0.015;
    const maxZcr = options.maxZcr ?? 0.68;
    const smoothFrames = options.smoothFrames ?? 5;
    const minDynamicRange = options.minDynamicRange ?? 0.2;
    const minActiveLogRms = options.minActiveLogRms ?? -3.8;

    const sorted = logRms.subarray(0, count).toSorted();
    const p20 = percentile(sorted, 0.2);
    const p85 = percentile(sorted, 0.85);
    const dynamicRange = p85 - p20;

    if (dynamicRange < minDynamicRange || p85 < minActiveLogRms) {
      return new Float64Array(count);
    }

    const lowThreshold = p20 + 0.28 * dynamicRange;
    const highThreshold = p20 + 0.72 * dynamicRange;
    const span = Math.max(highThreshold - lowThreshold, 0.12);
    const raw = new Float64Array(count);

    for (let i = 0; i < count; i += 1) {
      const e = logRms[i] ?? -6;
      const z = zcr[i] ?? 0;
      const energyScore = clamp((e - lowThreshold) / span, 0, 1);

      let zcrWeight = 1;

      if (z < minZcr) {
        zcrWeight = clamp(z / Math.max(minZcr, 1e-6), 0.25, 1);
      } else if (z > maxZcr) {
        zcrWeight = clamp(1 - (z - maxZcr) / Math.max(1 - maxZcr, 0.1), 0.2, 1);
      }

      raw[i] = energyScore * zcrWeight;
    }

    if (smoothFrames <= 1) return raw;

    const radius = Math.floor(smoothFrames / 2);
    const smoothed = new Float64Array(count);
    const prefix = new Float64Array(count + 1);

    for (let i = 0; i < count; i += 1) {
      prefix[i + 1] = (prefix[i] ?? 0) + (raw[i] ?? 0);
    }

    for (let i = 0; i < count; i += 1) {
      const lo = Math.max(0, i - radius);
      const hi = Math.min(count, i + radius + 1);

      smoothed[i] = ((prefix[hi] ?? 0) - (prefix[lo] ?? 0)) / Math.max(1, hi - lo);
    }

    return smoothed;
  };

  return {
    push,
    frameCount: () => count,
    finish,
  };
};
