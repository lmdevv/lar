/**
 * Finds where a subtitle file or a song's lyrics belong in a recording, from when its lines are
 * shown and when a voice is heard (`vocal-activity.ts`). A line's evidence at an offset is the
 * activity under it. Activity is measured against the seconds around it, so a wrong offset adds
 * up to about nothing however loud the recording is, and every offset a search tries doubles as
 * the measure of what chance reaches. A fit is returned only when it stands clear of that.
 */
import type { TimingMap, TimingPiece } from "@lar-media/contracts/timing";
import {
  isValidTimingMap,
  MAX_TIMING_OFFSET_MS,
  MAX_TIMING_PIECES,
} from "@lar-media/contracts/timing";
import { Data, Effect } from "effect";

import { FRAME_MS } from "./vocal-activity.ts";

/** When a line of a source is shown, in the source's own time. */
export interface Line {
  readonly startMs: number;
  readonly endMs: number;
}

/** What a search concluded. `score` is how far the fit stands above chance, in deviations. */
export type Fit = Data.TaggedEnum<{
  /** The lines belong to this recording, timed by `map`. */
  Fitted: { readonly map: TimingMap; readonly score: number };
  /** The evidence does not single out a timing: another cut or title, or too little speech. */
  Unproven: { readonly score: number };
}>;

/** Constructors and matchers for `Fit`. */
export const Fit = Data.taggedEnum<Fit>();

/** Running sums of the activity, so the activity under any span is one subtraction. */
type Sums = Float64Array;

const sumsOf = (activity: Float64Array): Sums => {
  const sums = new Float64Array(activity.length + 1);
  let total = 0;

  for (const [index, value] of activity.entries()) {
    total += value;
    sums[index + 1] = total;
  }

  return sums;
};

const upTo = (sums: Sums, frame: number): number =>
  sums[Math.max(0, Math.min(sums.length - 1, frame))] ?? 0;

const frameOf = (ms: number): number => Math.round(ms / FRAME_MS);

/** One number for each offset tried. */
type Values = Float32Array;

const deviationOf = (series: ReadonlyArray<Values>): number => {
  let count = 0;
  let sum = 0;
  let squares = 0;

  for (const values of series) {
    count += values.length;

    for (const value of values) {
      sum += value;
      squares += value * value;
    }
  }

  return count === 0 ? 0 : Math.sqrt(Math.max(0, squares / count - (sum / count) ** 2));
};

const indexOfMost = (values: Values): number => {
  let best = 0;

  for (const [index, value] of values.entries()) {
    if (value > (values[best] ?? -Infinity)) best = index;
  }

  return best;
};

/**
 * Frame rates a film's subtitles are timed for, over the rate of the file they meet: the same,
 * and each way between 23.976, 24, and 25 frames a second.
 */
const RATES: ReadonlyArray<number> = [
  1,
  1.001,
  1 / 1.001,
  25 / 24,
  24 / 25,
  25.025 / 24,
  24 / 25.025,
];

/** How finely, and how many steps either way, a rate found is moved for a slow drift. */
const DRIFT_STEP = 1e-4;

const DRIFT_STEPS = 30;

const COARSE_FRAMES = 5;

/** How far either side of a path its lines are tried at another rate, in coarse steps. */
const DRIFT_REACH = 30;

/** Two places no further apart than this, in coarse steps, are one. */
const ONE_PLACE = 5;

const REACH_FRAMES = frameOf(MAX_TIMING_OFFSET_MS);

const OFFSETS = (2 * REACH_FRAMES) / COARSE_FRAMES + 1;

/** Lines searched as one: enough to single out their offset among thousands. */
const BLOCK_LINES = 30;

/** Lines searched as one once the film is proven, to find short stretches around its cuts. */
const FINE_LINES = 6;

/** Minimum dialogue lines required for full block-based subtitle fitting. */
export const MIN_FIT_LINES = 60;

/** More lines than a film's dialogue; the search holds 15 KiB of numbers for each. */
export const MAX_FIT_LINES = 4000;

/** A line stays up after it is spoken; only its first seconds say when it was. */
const LINE_MAX_MS = 6000;

/** A voice is quieter in the moments before a line than in the line: where those moments lie. */
const PAUSE_FIRST = -22;

const PAUSE_END = -2;

const PAUSE_WEIGHT = 1.5;

/** What a cut must gain over staying, in deviations of one block. Chance alone reaches 4 to 5. */
const CUT_COST = 8;

/**
 * The same between short blocks once the film is proven, when a cut is likelier than lines no
 * voice speaks. The first whose every piece stands is taken.
 */
const FINE_CUT_COSTS: ReadonlyArray<number> = [4, 6];

/** What one offset must reach over its stretch. Another film's subtitles reach 7 at the most. */
const PROVEN = 8;

/** What each piece around a cut must reach on its own. */
const PIECE_PROVEN = 5;

/** The same for a piece found with short blocks, as a shorter one meets chance more often. */
const FINE_PROVEN = 6.5;

/** What a stretch of blocks must reach to count as heard where the path puts it. */
const STRETCH_HEARD = 1.25;

/** The most of a film, as a share of its blocks, that may go unheard in one stretch or be in doubt. */
const MAX_UNHEARD = 1 / 8;

const spanOf = (line: Line, rate: number) => ({
  first: frameOf(line.startMs * rate),
  end: frameOf(Math.min(line.endMs, line.startMs + LINE_MAX_MS) * rate),
});

/** The voice in one line placed from `first` to `end`, less the voice in the pause before it. */
const evidenceAt = (sums: Sums, first: number, end: number): number =>
  upTo(sums, end) -
  upTo(sums, first) -
  PAUSE_WEIGHT * (upTo(sums, first + PAUSE_END) - upTo(sums, first + PAUSE_FIRST));

const evidence = (sums: Sums, lines: ReadonlyArray<Line>, rate: number, offset: number): number => {
  let total = 0;

  for (const line of lines) {
    const { first, end } = spanOf(line, rate);

    total += evidenceAt(sums, first + offset, end + offset);
  }

  return total;
};

/** One block's evidence at every coarse offset. */
const searched = (sums: Sums, lines: ReadonlyArray<Line>, rate: number): Values => {
  const totals = new Float32Array(OFFSETS);

  for (const line of lines) {
    const { first, end } = spanOf(line, rate);

    for (let index = 0; index < OFFSETS; index++) {
      const offset = index * COARSE_FRAMES - REACH_FRAMES;

      totals[index] = (totals[index] ?? 0) + evidenceAt(sums, first + offset, end + offset);
    }
  }

  return totals;
};

interface Run {
  readonly firstBlock: number;
  readonly endBlock: number;
  /** Index of the coarse offset. */
  readonly offset: number;
}

interface Path {
  readonly rate: number;
  readonly runs: ReadonlyArray<Run>;
  readonly total: number;
  /** One block's deviation over every offset: what chance gives it. */
  readonly deviation: number;
  readonly blocks: ReadonlyArray<Values>;
}

/**
 * The offset of each block that gathers the most evidence in all, where changing offset between
 * two blocks costs `cost`.
 */
const bestPath = (
  blocks: ReadonlyArray<Values>,
  rate: number,
  deviation: number,
  cost: number,
): Path => {
  let totals = new Float32Array(OFFSETS);
  const moved: Array<{ readonly from: number; readonly at: Uint8Array }> = [];

  for (const [position, block] of blocks.entries()) {
    const from = indexOfMost(totals);
    const cut = position === 0 ? -Infinity : (totals[from] ?? 0) - cost;
    const at = new Uint8Array(OFFSETS);

    totals = totals.map((stay, index) => {
      if (cut > stay) at[index] = 1;

      return Math.max(stay, cut) + (block[index] ?? 0);
    });
    moved.push({ from, at });
  }

  const runs: Array<Run> = [];
  const last = indexOfMost(totals);
  let offset = last;
  let endBlock = blocks.length;

  for (let position = blocks.length - 1; position >= 0; position--) {
    const step = moved[position];

    if (position === 0 || step?.at[offset] === 1) {
      runs.unshift({ firstBlock: position, endBlock, offset });
      endBlock = position;
      offset = step?.from ?? offset;
    }
  }

  return { rate, runs, total: totals[last] ?? 0, deviation, blocks };
};

/** How far the value at `index` stands above the average of `values`, in deviations. */
const aboveMean = (values: Values, index: number): number => {
  const deviation = deviationOf([values]);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;

  return deviation === 0 ? 0 : ((values[index] ?? 0) - mean) / deviation;
};

/** How far a run's offset stands above every offset its own lines were tried at, in deviations. */
const scoreOf = ({ blocks }: Path, run: Run): number => {
  const totals = new Float32Array(OFFSETS);

  for (const block of blocks.slice(run.firstBlock, run.endBlock)) {
    for (const [index, value] of block.entries()) totals[index] = (totals[index] ?? 0) + value;
  }

  return aboveMean(totals, run.offset);
};

/** The longest stretch of blocks with no voice under their lines where `path` puts them. */
const longestUnheard = ({ blocks, runs }: Path): number => {
  const scores = runs.flatMap((run) =>
    blocks.slice(run.firstBlock, run.endBlock).map((block) => aboveMean(block, run.offset)),
  );

  let longest = 0;

  for (const first of scores.keys()) {
    let sum = 0;

    for (let end = first + 1; end <= scores.length; end++) {
      sum += scores[end - 1] ?? 0;

      if (sum / Math.sqrt(end - first) < STRETCH_HEARD) longest = Math.max(longest, end - first);
    }
  }

  return longest;
};

/**
 * One block's evidence at another rate, near where `path` already has it. Elsewhere it is the
 * block's average, which neither draws a path nor repels it.
 */
const nearPath = (
  sums: Sums,
  lines: ReadonlyArray<Line>,
  rate: number,
  path: Path,
  block: number,
): Values => {
  const given = path.blocks[block] ?? new Float32Array(OFFSETS);
  const at = path.runs.find((run) => block < run.endBlock)?.offset ?? 0;
  const middle = lines[lines.length >> 1]?.startMs ?? 0;
  const moved = Math.round(frameOf(middle * (path.rate - rate)) / COARSE_FRAMES);

  const near = new Float32Array(OFFSETS).fill(
    given.reduce((sum, value) => sum + value, 0) / OFFSETS,
  );

  for (let index = at + moved - DRIFT_REACH; index <= at + moved + DRIFT_REACH; index++) {
    if (index >= 0 && index < OFFSETS)
      near[index] = evidence(sums, lines, rate, index * COARSE_FRAMES - REACH_FRAMES);
  }

  return near;
};

/** `offset`, in frames, moved to where `lines` gather the most evidence nearby, within `±REACH_FRAMES`. */
const refined = (sums: Sums, lines: ReadonlyArray<Line>, rate: number, offset: number): number => {
  const lo = Math.max(-REACH_FRAMES, offset - 2 * COARSE_FRAMES);
  const hi = Math.min(REACH_FRAMES, offset + 2 * COARSE_FRAMES);
  let best = Math.max(lo, Math.min(hi, offset));
  let most = -Infinity;

  for (let near = lo; near <= hi; near++) {
    const total = evidence(sums, lines, rate, near);

    if (total > most) {
      most = total;
      best = near;
    }
  }

  return best;
};

/** The share of the lines two paths of the same film place apart. */
const disagreeing = (path: Path, other: Path): number => {
  const { length } = path.blocks;
  const scale = other.blocks.length / length;

  const placed = ({ runs }: Path, block: number) =>
    runs.find((run) => block < run.endBlock)?.offset ?? 0;

  const apart = path.blocks.filter(
    (_, block) => Math.abs(placed(path, block) - placed(other, (block + 0.5) * scale)) > ONE_PLACE,
  );

  return apart.length / length;
};

/** When, among the lines around a cut, `before`'s offset gives way to `after`'s. */
const cutAt = (
  sums: Sums,
  around: ReadonlyArray<Line>,
  rate: number,
  offsets: { readonly before: number; readonly after: number },
): number => {
  let gained = 0;
  let most = 0;
  let at = around[0]?.startMs ?? 0;

  for (const [index, line] of around.entries()) {
    gained +=
      evidence(sums, [line], rate, offsets.before) - evidence(sums, [line], rate, offsets.after);

    if (gained > most) {
      most = gained;
      at = around[index + 1]?.startMs ?? line.endMs;
    }
  }

  return at;
};

/** What another frame rate must gain over rate 1.0, in block deviations, to beat it. */
const RATE_MARGIN = 0.5;

/** Minimum lines required for one-to-one short embedded reference track matching. */
const SHORT_REF_MIN_LINES = 12;

/** Maximum start-time difference, in milliseconds, for one-to-one short reference cue matching. */
const SHORT_REF_TOLERANCE_MS = 150;

/** Minimum fraction of the longer track that must match one-to-one on a short reference. */
const SHORT_REF_MIN_RATIO = 0.75;

/** Minimum separation, in milliseconds, between distinct short-reference offset peaks. */
const SHORT_REF_PEAK_GAP_MS = 500;

/** Collapses near-simultaneous cues within `gapMs` into distinct start-time clusters. */
const collapseStartClusters = (lines: ReadonlyArray<Line>, gapMs: number): ReadonlyArray<Line> => {
  const kept: Array<Line> = [];

  for (const line of lines) {
    const prev = kept.at(-1);

    if (prev !== undefined && line.startMs - prev.startMs <= gapMs) continue;

    kept.push(line);
  }

  return kept;
};

/**
 * Fits a short subtitle track (`12` to `59` distinct cue starts) against an embedded reference
 * track from the same file by strict one-to-one start-time matching. Collapses simultaneous cues
 * within 150 ms before counting matches so multi-layer sign bursts cannot satisfy the proof gate.
 */
export const fitShortReference = (
  referenceGiven: ReadonlyArray<Line>,
  queryGiven: ReadonlyArray<Line>,
): Fit => {
  const reference = collapseStartClusters(
    referenceGiven
      .filter((line) => line.endMs > line.startMs)
      .toSorted((a, b) => a.startMs - b.startMs),
    SHORT_REF_TOLERANCE_MS,
  );

  const query = collapseStartClusters(
    queryGiven
      .filter((line) => line.endMs > line.startMs)
      .toSorted((a, b) => a.startMs - b.startMs),
    SHORT_REF_TOLERANCE_MS,
  );

  const maxLen = Math.max(reference.length, query.length);
  const minLen = Math.min(reference.length, query.length);
  const minRatio = maxLen < 20 ? 0.8 : SHORT_REF_MIN_RATIO;

  if (minLen < SHORT_REF_MIN_LINES || maxLen > MAX_FIT_LINES) return Fit.Unproven({ score: 0 });

  if (minLen / maxLen < minRatio) return Fit.Unproven({ score: 0 });

  /** Two-pointer greedy one-to-one start-time match at `(rate, offsetMs)`. */
  const evaluate = (rate: number, offsetMs: number) => {
    const residuals: Array<number> = [];
    let r = 0;
    let q = 0;

    while (r < reference.length && q < query.length) {
      const refStart = reference[r]?.startMs ?? 0;
      const queryStart = (query[q]?.startMs ?? 0) * rate + offsetMs;
      const diff = refStart - queryStart;

      if (Math.abs(diff) <= SHORT_REF_TOLERANCE_MS) {
        residuals.push(diff);
        r += 1;
        q += 1;
      } else if (diff < -SHORT_REF_TOLERANCE_MS) {
        r += 1;
      } else {
        q += 1;
      }
    }

    return residuals;
  };

  interface RateCandidate {
    readonly rate: number;
    readonly offsetMs: number;
    readonly matched: number;
    readonly secondMatched: number;
    readonly medianAbsError: number;
  }

  const searchRate = (rate: number): RateCandidate | undefined => {
    const diffs: Array<number> = [];

    for (const qLine of query) {
      const scaled = qLine.startMs * rate;

      for (const rLine of reference) {
        const diff = rLine.startMs - scaled;

        if (Math.abs(diff) <= MAX_TIMING_OFFSET_MS) diffs.push(diff);
      }
    }

    if (diffs.length < SHORT_REF_MIN_LINES) return undefined;

    diffs.sort((a, b) => a - b);

    // Collect top distinct candidate offset windows of width `2 * SHORT_REF_TOLERANCE_MS`.
    const peaks: Array<{ readonly offsetMs: number; readonly count: number }> = [];
    let right = 0;

    for (let left = 0; left < diffs.length; left++) {
      const lo = diffs[left] ?? 0;

      while (right < diffs.length && (diffs[right] ?? 0) <= lo + 2 * SHORT_REF_TOLERANCE_MS) {
        right += 1;
      }

      const count = right - left;

      if (count >= Math.ceil(maxLen * 0.3)) {
        const mid = diffs[(left + right - 1) >> 1] ?? lo;

        peaks.push({ offsetMs: Math.round(mid), count });
      }
    }

    peaks.sort((a, b) => b.count - a.count);

    const distinct: Array<number> = [];

    for (const peak of peaks) {
      if (distinct.some((kept) => Math.abs(kept - peak.offsetMs) <= SHORT_REF_PEAK_GAP_MS))
        continue;

      distinct.push(peak.offsetMs);

      if (distinct.length >= 16) break;
    }

    let bestOffset = 0;
    let bestMatched = 0;
    let bestMedianAbs = Infinity;
    let secondMatched = 0;

    for (const rawOffset of distinct) {
      const initial = evaluate(rate, rawOffset);

      if (initial.length === 0) continue;

      const sortedRes = initial.toSorted((a, b) => a - b);
      const refinedOffset = Math.round(rawOffset + (sortedRes[sortedRes.length >> 1] ?? 0));

      if (Math.abs(refinedOffset) > MAX_TIMING_OFFSET_MS) continue;

      const refinedRes = evaluate(rate, refinedOffset);
      const matched = refinedRes.length;
      const absRes = refinedRes.map((v) => Math.abs(v)).toSorted((a, b) => a - b);
      const medianAbs = absRes[absRes.length >> 1] ?? Infinity;

      if (matched > bestMatched || (matched === bestMatched && medianAbs < bestMedianAbs)) {
        if (Math.abs(refinedOffset - bestOffset) > SHORT_REF_PEAK_GAP_MS) {
          secondMatched = Math.max(secondMatched, bestMatched);
        }

        bestOffset = refinedOffset;
        bestMatched = matched;
        bestMedianAbs = medianAbs;
      } else if (Math.abs(refinedOffset - bestOffset) > SHORT_REF_PEAK_GAP_MS) {
        secondMatched = Math.max(secondMatched, matched);
      }
    }

    if (bestMatched === 0) return undefined;

    return {
      rate,
      offsetMs: bestOffset,
      matched: bestMatched,
      secondMatched,
      medianAbsError: bestMedianAbs,
    };
  };

  const unity = searchRate(1);
  let best = unity;
  const nonUnityGain = Math.max(2, Math.ceil(maxLen * 0.1));

  for (const rate of RATES) {
    if (rate === 1) continue;

    const candidate = searchRate(rate);

    if (candidate === undefined) continue;

    const unityMatched = unity?.matched ?? 0;

    if (candidate.matched < unityMatched + nonUnityGain) continue;

    if (
      best === undefined ||
      candidate.matched > best.matched ||
      (candidate.matched === best.matched && candidate.medianAbsError < best.medianAbsError)
    ) {
      best = candidate;
    }
  }

  if (best === undefined) return Fit.Unproven({ score: 0 });

  const ratio = best.matched / maxLen;
  const minMargin = Math.max(3, Math.ceil(maxLen * 0.25));

  if (ratio < minRatio || best.matched - best.secondMatched < minMargin) {
    return Fit.Unproven({ score: ratio });
  }

  const map: TimingMap = [{ fromMs: 0, rate: best.rate, offsetMs: best.offsetMs }];

  return isValidTimingMap(map)
    ? Fit.Fitted({ map, score: ratio * 10 })
    : Fit.Unproven({ score: 0 });
};

/**
 * Fits a film or episode's subtitle lines to its audio: one offset at one of the known frame
 * rates, and another offset after each place the two were cut apart. It tries every offset within
 * `MAX_TIMING_OFFSET_MS`, giving way to other work between blocks of lines. Long blocks prove that
 * the lines belong to the recording at all; only then do short ones look for its cuts.
 */
export const fitSubtitles = Effect.fn("Sync.fitSubtitles")(function* (
  activity: Float64Array,
  given: ReadonlyArray<Line>,
): Effect.fn.Return<Fit> {
  const lines = given
    .filter((line) => line.endMs > line.startMs)
    .toSorted((a, b) => a.startMs - b.startMs);

  if (lines.length < MIN_FIT_LINES || lines.length > MAX_FIT_LINES)
    return Fit.Unproven({ score: 0 });

  const sums = sumsOf(activity);

  /** The lines in blocks of about `size`. */
  const blocksOf = (size: number) => {
    const count = Math.floor(lines.length / size);
    const first = (block: number) => Math.round((block * lines.length) / count);

    return Array.from({ length: count }, (_, block) => lines.slice(first(block), first(block + 1)));
  };

  const searchedAt = Effect.fnUntraced(function* (
    blocks: ReadonlyArray<ReadonlyArray<Line>>,
    rate: number,
  ) {
    const found: Array<Values> = [];

    for (const block of blocks) {
      found.push(searched(sums, block, rate));
      yield* Effect.yieldNow;
    }

    return found;
  });

  const blocks = blocksOf(BLOCK_LINES);
  let unityRatio = -Infinity;
  let path: Path | undefined;

  for (const rate of RATES) {
    const values = yield* searchedAt(blocks, rate);
    const deviation = deviationOf(values);
    const found = bestPath(values, rate, deviation, CUT_COST * deviation);
    const ratio = found.deviation === 0 ? -Infinity : found.total / found.deviation;

    if (rate === 1) {
      unityRatio = ratio;
      path = found;
    } else if (
      ratio > unityRatio + RATE_MARGIN &&
      (path === undefined ||
        ratio > (path.deviation === 0 ? -Infinity : path.total / path.deviation))
    ) {
      path = found;
    }

    yield* Effect.yieldNow;
  }

  if (path === undefined) return Fit.Unproven({ score: 0 });

  const known = path;
  const standing = Math.max(...known.runs.map((run) => scoreOf(known, run)));

  if (standing < PIECE_PROVEN) return Fit.Unproven({ score: standing });

  const cost = CUT_COST * known.deviation;
  let drifting: Path | undefined;

  for (let step = -DRIFT_STEPS; step <= DRIFT_STEPS; step++) {
    const rate = known.rate * (1 + step * DRIFT_STEP);
    const values = blocks.map((block, index) => nearPath(sums, block, rate, known, index));
    const found = bestPath(values, rate, known.deviation, cost);

    if (found.total > (drifting?.total ?? known.total + cost)) drifting = found;
    yield* Effect.yieldNow;
  }

  if (drifting !== undefined)
    path = { ...drifting, blocks: yield* searchedAt(blocks, drifting.rate) };

  const proven = path;
  const { rate } = proven;
  const scores = proven.runs.map((run) => scoreOf(proven, run));
  const score = Math.max(...scores);

  if (
    score < PROVEN ||
    scores.some((one) => one < PIECE_PROVEN) ||
    proven.runs.length > MAX_TIMING_PIECES ||
    longestUnheard(proven) > Math.max(1, blocks.length * MAX_UNHEARD)
  )
    return Fit.Unproven({ score });

  const fineBlocks = blocksOf(FINE_LINES);
  const fineValues = yield* searchedAt(fineBlocks, rate);
  const fineDeviation = deviationOf(fineValues);

  const candidates = FINE_CUT_COSTS.map((fineCost) =>
    bestPath(
      fineValues,
      rate,
      fineDeviation,
      fineCost * fineDeviation * Math.sqrt(BLOCK_LINES / FINE_LINES),
    ),
  );

  const fine = candidates.find(
    (found) =>
      found.runs.length <= MAX_TIMING_PIECES &&
      found.runs.every((run) => scoreOf(found, run) >= FINE_PROVEN),
  );

  // The search that cuts most easily may doubt the answer in places, but not in much of the film.
  if (candidates.some((found) => disagreeing(found, fine ?? proven) > MAX_UNHEARD))
    return Fit.Unproven({ score });

  const { runs } = fine ?? proven;
  const searchedBlocks = fine === undefined ? blocks : fineBlocks;

  const linesIn = (firstBlock: number, endBlock: number) =>
    searchedBlocks.slice(Math.max(0, firstBlock), endBlock).flat();

  const frames = runs.map((run) =>
    refined(
      sums,
      linesIn(run.firstBlock, run.endBlock),
      rate,
      run.offset * COARSE_FRAMES - REACH_FRAMES,
    ),
  );

  const map = runs.map((run, index): TimingPiece => {
    const after = frames[index] ?? 0;
    const before = frames[index - 1];
    const offsetMs = after * FRAME_MS;

    if (before === undefined) return { fromMs: 0, rate, offsetMs };

    const around = linesIn(run.firstBlock - 1, run.firstBlock + 1);
    const fromMs = cutAt(sums, around, rate, { before, after });

    return { fromMs, rate, offsetMs };
  });

  return isValidTimingMap(map) ? Fit.Fitted({ map, score }) : Fit.Unproven({ score: 0 });
});

/** How far lyrics are moved at most: an edition with another intro is longer, so not found. */
const LYRICS_REACH = frameOf(8000);

/** Fewer lines than this leave too little in each part of a song to compare. */
const MIN_LYRICS = 20;

/** The quiet before a sung line, in frames before it. */
const BREATH_FIRST = -40;

const BREATH_END = -3;

const SUNG_MAX_MS = 3000;

/** How far apart, in frames, the parts of a song may place it and still agree. */
const AGREEING = frameOf(200);

/** Two peaks nearer than this are one. */
const ONE_PEAK = frameOf(500);

/** What the best place must gain over the next best, in deviations. */
const LYRICS_CLEAR = 0.5;

/** How far above its own average each part must stand there, in deviations. */
const PART_PROVEN = 2.25;

/** The parts of a song that must each place it alike on their own, after the whole of it. */
const PARTS: ReadonlyArray<(index: number, count: number) => boolean> = [
  () => true,
  (index, count) => index < count / 3,
  (index, count) => index >= count / 3 && index < (2 * count) / 3,
  (index, count) => index >= (2 * count) / 3,
  (index) => index % 2 === 0,
  (index) => index % 2 === 1,
];

/**
 * Fits a song's lyrics to its audio by one offset. An instrument plays where a voice does, so
 * singing is told from music by lines starting: a voice under the first words of each and less of
 * it just before. Three thirds of the song, its even lines, and its odd lines must all find the
 * same place, and the whole of it no second place nearly as good, or the lyrics stay unproven.
 */
export const fitLyrics = (activity: Float64Array, given: ReadonlyArray<Line>): Fit => {
  const lines = given.toSorted((a, b) => a.startMs - b.startMs);

  if (lines.length < MIN_LYRICS || lines.length > MAX_FIT_LINES) return Fit.Unproven({ score: 0 });

  const sums = sumsOf(activity);
  const parts = PARTS.map(() => new Float32Array(2 * LYRICS_REACH + 1));

  for (const [position, line] of lines.entries()) {
    const first = frameOf(line.startMs);
    const next = lines[position + 1]?.startMs ?? Infinity;

    const frames = Math.max(
      1,
      frameOf(Math.min(line.endMs, next, line.startMs + SUNG_MAX_MS) - line.startMs),
    );

    const weight = frames / (BREATH_END - BREATH_FIRST);
    const within = parts.filter((_, part) => PARTS[part]?.(position, lines.length) === true);

    for (let index = 0; index <= 2 * LYRICS_REACH; index++) {
      const at = first + index - LYRICS_REACH;
      const sung = upTo(sums, at + frames) - upTo(sums, at);
      const breath = upTo(sums, at + BREATH_END) - upTo(sums, at + BREATH_FIRST);

      for (const part of within) part[index] = (part[index] ?? 0) + sung - weight * breath;
    }
  }

  const whole = parts[0] ?? new Float32Array(1);
  const best = indexOfMost(whole);
  const others = whole.filter((_, index) => Math.abs(index - best) > ONE_PEAK);
  const deviation = deviationOf([whole]);

  const score =
    deviation === 0 ? 0 : ((whole[best] ?? 0) - (others[indexOfMost(others)] ?? 0)) / deviation;

  const agreed = parts.every(
    (part) =>
      Math.abs(indexOfMost(part) - best) <= AGREEING && aboveMean(part, best) >= PART_PROVEN,
  );

  return agreed && score >= LYRICS_CLEAR
    ? Fit.Fitted({
        map: [{ fromMs: 0, rate: 1, offsetMs: (best - LYRICS_REACH) * FRAME_MS }],
        score,
      })
    : Fit.Unproven({ score });
};
