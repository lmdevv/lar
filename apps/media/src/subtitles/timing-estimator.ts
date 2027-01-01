/**
 * Lightweight, deterministic subtitle timeline transform estimator.
 *
 * Aligns a candidate subtitle's dialogue cue intervals against either an embedded reference
 * subtitle track (`auto-reference`, text ASS cues or bitmap packet timestamps) or speech intervals
 * extracted via speech-band-filtered `ffmpeg silencedetect` windows (`auto-audio`). Searches exact
 * framerate ratios (`1.0`, `25/23.976`, `23.976/25`, `24/23.976`, `23.976/24`) and bounded offsets
 * with coarse-to-fine overlap scoring and z-score confidence gating so low-confidence or
 * already-synced tracks are left untouched.
 */
import {
  TIMING_OFFSET_MAX_MS,
  TIMING_OFFSET_MIN_MS,
  TIMING_RATE_SCALE_MIN,
  type TimingTransform,
} from "@lar-media/contracts/timing-transform";
import { Duration, Effect, Option } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { burnableText, readWithin, textStyle } from "./burned-text.ts";
import {
  parseAssDialogueIntervals,
  parseWebVttCueIntervals,
  type SubtitleCueInterval,
} from "./timeline-transform.ts";

/** A half-open time interval in whole milliseconds. */
export type TimeInterval = SubtitleCueInterval;

/** A parsed bitmap subtitle packet from ffprobe. */
export interface BitmapPacket {
  readonly ptsMs: number;
  readonly durationMs?: number;
  readonly sizeBytes?: number;
}

/** A contiguous audio probe window on the media timeline. */
export interface AudioWindow {
  readonly startSec: number;
  readonly durationSec: number;
}

/** Hard cap (6 hours) on the estimator's timeline span so prefix tables stay under ~3.5 MiB. */
export const MAX_ESTIMATOR_SPAN_MS = 6 * 3_600_000;

/** Standard cinema / PAL / NTSC framerate drift ratios searched alongside 1.0. */
const RATE_SCALE_CANDIDATES: ReadonlyArray<number> = [
  1,
  25 / (24_000 / 1001),
  24_000 / 1001 / 25,
  24 / (24_000 / 1001),
  24_000 / 1001 / 24,
];

/** Outcome of estimating a non-destructive timeline transform. */
export type EstimationOutcome =
  | {
      readonly status: "estimated";
      readonly transform: TimingTransform;
      readonly score: number;
      readonly zScore: number;
    }
  | {
      readonly status: "already-synced";
      readonly confidence: number;
      readonly offsetMs: number;
    }
  | {
      readonly status: "low-confidence";
      readonly confidence: number;
    };

/** Tunable bounds for pure interval-based transform estimation. */
export interface EstimateOptions {
  /** Symmetric offset search bound in ms (default 60_000, clamped to TIMING_OFFSET_MAX_MS). */
  readonly maxOffsetMs?: number;
  /** Upper bound in ms for reference intervals (clamped to MAX_ESTIMATOR_SPAN_MS). */
  readonly maxTimelineMs?: number;
  /** Minimum overlap score to accept an alignment (default 0.55). */
  readonly minScore?: number;
  /** Minimum peak z-score over off-sync background offsets (default 2.0). */
  readonly minZScore?: number;
  /** Minimum combined confidence in [0, 1] (default 0.6). */
  readonly minConfidence?: number;
  /** Offsets within ±deadbandMs at rateScale=1 count as already synced (default 120). */
  readonly alreadySyncedMs?: number;
  /** Candidate framerate scales to test (defaults to RATE_SCALE_CANDIDATES). */
  readonly rateScales?: ReadonlyArray<number>;
  /** Probed reference windows when audio speech was sampled across sub-ranges of a long file. */
  readonly observedWindows?: ReadonlyArray<TimeInterval>;
}

const BIN_MS = 100;

const COARSE_STEP_MS = 100;

const FINE_RADIUS_MS = 300;

const FINE_STEP_MS = 25;

const REFINE_RADIUS_MS = 40;

const REFINE_STEP_MS = 5;

const PEAK_SEPARATION_MS = 1_000;

const BACKGROUND_EXCLUSION_MS = 2_000;

const MIN_CUE_COUNT = 4;

const MIN_REF_COUNT = 2;

const MIN_RATE_SPAN_MS = 10_000;

const RATE_SCALE_MARGIN = 0.03;

const MAX_REFERENCE_BYTES = 4 * 1024 * 1024;

const MAX_SINGLE_AUDIO_WINDOW_SECONDS = 1_200;

const SAMPLED_AUDIO_WINDOW_SECONDS = 600;

const SLOW_OPENING_THRESHOLD_SECONDS = 120;

const MIN_SPEECH_MS = 150;

const BITMAP_DEFAULT_DURATION_MS = 2_500;

const BITMAP_MAX_PACKET_DURATION_MS = 15_000;

const BITMAP_MAX_PGS_PAIR_DURATION_MS = 4_000;

const BITMAP_FALLBACK_GAP_MARGIN_MS = 100;

const PGS_CLEAR_MAX_BYTES = 64;

const MAX_BITMAP_LINES = 50_000;

const EMPTY_INTERVALS: ReadonlyArray<TimeInterval> = [];

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

const finiteStartOffsetMs = (startSeconds: number): number =>
  Number.isFinite(startSeconds) ? Math.round(startSeconds * 1000) : 0;

/** Sorts intervals by `startMs`, merges overlapping/touching spans, and optionally clamps to `maxMs`. */
const normalizeIntervals = (
  intervals: ReadonlyArray<TimeInterval>,
  maxMs?: number,
): ReadonlyArray<TimeInterval> => {
  const limit =
    maxMs !== undefined && Number.isFinite(maxMs) ? Math.max(0, Math.round(maxMs)) : undefined;

  const valid = intervals
    .flatMap((item): ReadonlyArray<TimeInterval> => {
      if (
        !Number.isFinite(item.startMs) ||
        !Number.isFinite(item.endMs) ||
        item.endMs <= item.startMs
      ) {
        return EMPTY_INTERVALS;
      }

      const startMs = Math.max(0, Math.round(item.startMs));
      const rawEndMs = Math.round(item.endMs);

      if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(rawEndMs)) {
        return EMPTY_INTERVALS;
      }

      if (limit !== undefined && startMs >= limit) return EMPTY_INTERVALS;

      const endMs = limit === undefined ? rawEndMs : Math.min(rawEndMs, limit);

      return endMs > startMs ? [{ startMs, endMs }] : EMPTY_INTERVALS;
    })
    .toSorted((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  const merged: Array<TimeInterval> = [];

  for (const current of valid) {
    const previous = merged.at(-1);

    if (previous === undefined || current.startMs > previous.endMs) {
      merged.push(current);
    } else if (current.endMs > previous.endMs) {
      merged[merged.length - 1] = { startMs: previous.startMs, endMs: current.endMs };
    }
  }

  return merged;
};

/** Parses `ametadata` `lavfi.silence_start` / `lavfi.silence_end` output into silence intervals. */
export const parseSilenceIntervals = (
  metadata: string,
  offsetMs: number,
  limitMs: number,
): ReadonlyArray<TimeInterval> => {
  const silences: Array<TimeInterval> = [];
  let startMs: number | undefined;

  for (const [, event, seconds] of metadata.matchAll(/^lavfi\.silence_(start|end)=(\S+)$/gmu)) {
    const time = offsetMs + Math.round(Number(seconds) * 1000);

    if (!Number.isSafeInteger(time) || time < offsetMs || time > limitMs) continue;

    if (event === "start") {
      startMs = time;
    } else if (startMs !== undefined && time > startMs) {
      silences.push({ startMs, endMs: time });
      startMs = undefined;
    }
  }

  if (startMs !== undefined && startMs < limitMs) {
    silences.push({ startMs, endMs: limitMs });
  }

  return normalizeIntervals(silences);
};

/** Inverts detected silence spans within `[windowStartMs, windowEndMs]` into active speech spans. */
export const invertSilenceToSpeech = (
  silences: ReadonlyArray<TimeInterval>,
  windowStartMs: number,
  windowEndMs: number,
): ReadonlyArray<TimeInterval> => {
  if (windowEndMs <= windowStartMs) return [];

  const normalized = normalizeIntervals(silences);
  const speech: Array<TimeInterval> = [];
  let cursor = windowStartMs;

  for (const silence of normalized) {
    const start = Math.max(windowStartMs, silence.startMs);
    const end = Math.min(windowEndMs, silence.endMs);

    if (start > cursor && start - cursor >= MIN_SPEECH_MS) {
      speech.push({ startMs: cursor, endMs: start });
    }

    if (end > cursor) cursor = end;
  }

  if (windowEndMs > cursor && windowEndMs - cursor >= MIN_SPEECH_MS) {
    speech.push({ startMs: cursor, endMs: windowEndMs });
  }

  return speech;
};

/**
 * Parses ffprobe `compact=p=0` output for `packet=pts_time,duration_time,size`, discarding
 * non-finite, out-of-range, or corrupt timestamps beyond `maxTimelineMs`.
 */
export const parseBitmapPackets = (
  listing: string,
  startOffsetMs: number,
  maxTimelineMs: number,
): ReadonlyArray<BitmapPacket> => {
  const safeOffset = Number.isFinite(startOffsetMs) ? Math.round(startOffsetMs) : 0;

  const safeLimit = Math.max(
    0,
    Math.min(MAX_ESTIMATOR_SPAN_MS, Number.isFinite(maxTimelineMs) ? Math.round(maxTimelineMs) : 0),
  );

  const packets: Array<BitmapPacket> = [];

  for (const rawLine of listing.split("\n", MAX_BITMAP_LINES)) {
    const trimmed = rawLine.trim();

    if (trimmed === "") continue;

    let rawPts: string | undefined;
    let rawDuration: string | undefined;
    let rawSize: string | undefined;

    for (const part of trimmed.split("|")) {
      const eq = part.indexOf("=");

      if (eq === -1) continue;

      const key = part.slice(0, eq);
      const value = part.slice(eq + 1);

      if (key === "pts_time") rawPts = value;
      else if (key === "duration_time") rawDuration = value;
      else if (key === "size") rawSize = value;
    }

    if (rawPts === undefined || !/^-?\d+(?:\.\d+)?$/u.test(rawPts)) continue;

    const ptsSec = Number(rawPts);

    if (!Number.isFinite(ptsSec)) continue;

    const ptsMs = Math.round(ptsSec * 1000) - safeOffset;

    if (!Number.isSafeInteger(ptsMs) || ptsMs < 0 || ptsMs > safeLimit) continue;

    let durationMs: number | undefined;

    if (rawDuration !== undefined && /^\d+(?:\.\d+)?$/u.test(rawDuration)) {
      const durSec = Number(rawDuration);

      if (Number.isFinite(durSec)) {
        const parsed = Math.round(durSec * 1000);

        if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= BITMAP_MAX_PACKET_DURATION_MS) {
          durationMs = parsed;
        }
      }
    }

    let sizeBytes: number | undefined;

    if (rawSize !== undefined && /^\d+$/u.test(rawSize)) {
      const parsed = Number(rawSize);

      if (Number.isSafeInteger(parsed) && parsed >= 0) sizeBytes = parsed;
    }

    const packet: BitmapPacket =
      durationMs !== undefined && sizeBytes !== undefined
        ? { ptsMs, durationMs, sizeBytes }
        : durationMs !== undefined
          ? { ptsMs, durationMs }
          : sizeBytes !== undefined
            ? { ptsMs, sizeBytes }
            : { ptsMs };

    packets.push(packet);
  }

  return packets;
};

/**
 * Converts parsed bitmap subtitle packets into display intervals.
 *
 * Blu-ray PGS (`hdmv_pgs_subtitle`) emits display sets followed by tiny empty clear sets, whereas
 * VobSub (`dvd_subtitle`) and other bitmap formats emit one complete SPU cue per packet.
 */
export const bitmapPacketsToIntervals = (
  packets: ReadonlyArray<BitmapPacket>,
  codec: string,
  maxTimelineMs: number = MAX_ESTIMATOR_SPAN_MS,
): ReadonlyArray<TimeInterval> => {
  const safeLimit = Math.max(
    0,
    Math.min(MAX_ESTIMATOR_SPAN_MS, Number.isFinite(maxTimelineMs) ? Math.round(maxTimelineMs) : 0),
  );

  const sorted = packets
    .filter(
      (packet) =>
        Number.isSafeInteger(packet.ptsMs) && packet.ptsMs >= 0 && packet.ptsMs <= safeLimit,
    )
    .toSorted((a, b) => a.ptsMs - b.ptsMs);

  if (sorted.length === 0) return EMPTY_INTERVALS;

  const intervals: Array<TimeInterval> = [];

  if (codec === "hdmv_pgs_subtitle") {
    // Coalesce multi-segment PGS display sets sharing a timestamp (raw .sup emits 3-5 segments per pts).
    const events: Array<{
      ptsMs: number;
      durationMs: number | undefined;
      sizeBytes: number | undefined;
    }> = [];

    for (const packet of sorted) {
      const prev = events.at(-1);

      if (prev !== undefined && Math.abs(packet.ptsMs - prev.ptsMs) <= 1) {
        if (packet.sizeBytes !== undefined) {
          prev.sizeBytes = (prev.sizeBytes ?? 0) + packet.sizeBytes;
        }

        if (prev.durationMs === undefined && packet.durationMs !== undefined) {
          prev.durationMs = packet.durationMs;
        }
      } else {
        events.push({
          ptsMs: packet.ptsMs,
          durationMs: packet.durationMs,
          sizeBytes: packet.sizeBytes,
        });
      }
    }

    const hasSizes = events.some((event) => event.sizeBytes !== undefined);

    if (hasSizes) {
      let openStartMs: number | undefined;

      for (const event of events) {
        const isClear = event.sizeBytes !== undefined && event.sizeBytes <= PGS_CLEAR_MAX_BYTES;

        if (isClear) {
          if (openStartMs !== undefined) {
            const gap = event.ptsMs - openStartMs;

            if (gap >= 100 && gap <= BITMAP_MAX_PACKET_DURATION_MS) {
              intervals.push({ startMs: openStartMs, endMs: event.ptsMs });
            } else if (gap > BITMAP_MAX_PACKET_DURATION_MS) {
              intervals.push({
                startMs: openStartMs,
                endMs: Math.min(safeLimit, openStartMs + BITMAP_DEFAULT_DURATION_MS),
              });
            }

            openStartMs = undefined;
          }

          continue;
        }

        if (openStartMs !== undefined) {
          const gap = event.ptsMs - openStartMs;

          const endMs = Math.min(
            safeLimit,
            openStartMs +
              (gap > BITMAP_FALLBACK_GAP_MARGIN_MS
                ? Math.min(BITMAP_DEFAULT_DURATION_MS, gap - BITMAP_FALLBACK_GAP_MARGIN_MS)
                : Math.max(0, gap)),
          );

          if (endMs > openStartMs) intervals.push({ startMs: openStartMs, endMs });
          openStartMs = undefined;
        }

        if (
          event.durationMs !== undefined &&
          event.durationMs > 0 &&
          event.durationMs <= BITMAP_MAX_PACKET_DURATION_MS
        ) {
          intervals.push({
            startMs: event.ptsMs,
            endMs: Math.min(safeLimit, event.ptsMs + event.durationMs),
          });
        } else {
          openStartMs = event.ptsMs;
        }
      }

      if (openStartMs !== undefined) {
        intervals.push({
          startMs: openStartMs,
          endMs: Math.min(safeLimit, openStartMs + BITMAP_DEFAULT_DURATION_MS),
        });
      }

      return normalizeIntervals(intervals, safeLimit);
    }

    // Fallback when packet sizes are unavailable: pair alternating show/clear packets.
    for (let index = 0; index < events.length; index += 1) {
      const current = events[index];

      if (current === undefined) continue;

      const next = events[index + 1];
      const gap = next === undefined ? BITMAP_DEFAULT_DURATION_MS : next.ptsMs - current.ptsMs;

      if (gap >= 200 && gap <= BITMAP_MAX_PGS_PAIR_DURATION_MS) {
        intervals.push({ startMs: current.ptsMs, endMs: Math.min(safeLimit, current.ptsMs + gap) });
        index += 1;
      } else {
        intervals.push({
          startMs: current.ptsMs,
          endMs: Math.min(safeLimit, current.ptsMs + BITMAP_DEFAULT_DURATION_MS),
        });
      }
    }

    return normalizeIntervals(intervals, safeLimit);
  }

  // VobSub (dvd_subtitle) and other non-PGS bitmap codecs: each packet is an independent SPU cue.
  for (let index = 0; index < sorted.length; index += 1) {
    const packet = sorted[index];

    if (packet === undefined) continue;

    const startMs = packet.ptsMs;
    let duration: number;

    if (
      packet.durationMs !== undefined &&
      packet.durationMs > 0 &&
      packet.durationMs <= BITMAP_MAX_PACKET_DURATION_MS
    ) {
      duration = packet.durationMs;
    } else {
      let nextPtsMs: number | undefined;

      for (let look = index + 1; look < sorted.length; look += 1) {
        const candidateNext = sorted[look];

        if (candidateNext !== undefined && candidateNext.ptsMs > startMs) {
          nextPtsMs = candidateNext.ptsMs;
          break;
        }
      }

      if (nextPtsMs !== undefined) {
        const nextGap = nextPtsMs - startMs;

        duration =
          nextGap > BITMAP_FALLBACK_GAP_MARGIN_MS
            ? Math.min(BITMAP_DEFAULT_DURATION_MS, nextGap - BITMAP_FALLBACK_GAP_MARGIN_MS)
            : nextGap;
      } else {
        duration = BITMAP_DEFAULT_DURATION_MS;
      }
    }

    const endMs = Math.min(safeLimit, startMs + duration);

    if (endMs > startMs) intervals.push({ startMs, endMs });
  }

  return normalizeIntervals(intervals, safeLimit);
};

/**
 * Plans bounded speech-detection windows (up to 20 minutes of decoded audio total): one contiguous
 * pass for media up to 20 minutes, or a head+tail pair for longer features so slow openings and
 * framerate drift across the runtime are both captured while keeping CPU cost bounded.
 */
export const planAudioWindows = (
  durationSec: number,
  candidate: ReadonlyArray<TimeInterval>,
): ReadonlyArray<AudioWindow> => {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [];

  const effectiveDuration = Math.min(durationSec, MAX_ESTIMATOR_SPAN_MS / 1000);

  if (effectiveDuration <= MAX_SINGLE_AUDIO_WINDOW_SECONDS) {
    return [{ startSec: 0, durationSec: effectiveDuration }];
  }

  const firstCue = candidate[0];
  const lastCue = candidate.at(-1);
  const firstCueSec = firstCue === undefined ? 0 : firstCue.startMs / 1000;
  const lastCueSec = lastCue === undefined ? effectiveDuration : lastCue.endMs / 1000;

  const headStart =
    firstCueSec > SLOW_OPENING_THRESHOLD_SECONDS
      ? Math.min(
          effectiveDuration - SAMPLED_AUDIO_WINDOW_SECONDS,
          Math.max(0, Math.floor(firstCueSec - 60)),
        )
      : 0;

  const headEnd = headStart + SAMPLED_AUDIO_WINDOW_SECONDS;

  const tailEnd =
    lastCueSec > headEnd + SLOW_OPENING_THRESHOLD_SECONDS
      ? Math.min(effectiveDuration, Math.ceil(lastCueSec + 60))
      : effectiveDuration;

  const tailStart = Math.max(
    headEnd,
    Math.min(
      effectiveDuration - SAMPLED_AUDIO_WINDOW_SECONDS,
      tailEnd - SAMPLED_AUDIO_WINDOW_SECONDS,
    ),
  );

  if (tailStart <= headEnd + 1) {
    return [
      {
        startSec: headStart,
        durationSec: Math.min(MAX_SINGLE_AUDIO_WINDOW_SECONDS, effectiveDuration - headStart),
      },
    ];
  }

  return [
    { startSec: headStart, durationSec: SAMPLED_AUDIO_WINDOW_SECONDS },
    {
      startSec: tailStart,
      durationSec: Math.min(SAMPLED_AUDIO_WINDOW_SECONDS, effectiveDuration - tailStart),
    },
  ];
};

/** Exact two-pointer overlap in milliseconds between two sorted, non-overlapping interval arrays. */
const exactOverlapMs = (
  left: ReadonlyArray<TimeInterval>,
  right: ReadonlyArray<TimeInterval>,
): number => {
  let i = 0;
  let j = 0;
  let overlap = 0;

  while (i < left.length && j < right.length) {
    const a = left[i];
    const b = right[j];

    if (a === undefined || b === undefined) break;

    const start = Math.max(a.startMs, b.startMs);
    const end = Math.min(a.endMs, b.endMs);

    if (end > start) overlap += end - start;

    if (a.endMs < b.endMs) i += 1;
    else j += 1;
  }

  return overlap;
};

const totalDurationMs = (intervals: ReadonlyArray<TimeInterval>): number =>
  intervals.reduce((sum, item) => sum + (item.endMs - item.startMs), 0);

interface ReferencePrefix {
  readonly prefix: Float64Array;
  readonly numBins: number;
}

/**
 * Builds a prefix-sum table at `BIN_MS` resolution so coarse overlap queries run in O(1) per cue.
 * `prefix[k]` holds the total milliseconds of `reference` in `[0, k * BIN_MS)`. Hard-clamped to
 * `MAX_ESTIMATOR_SPAN_MS` so allocations remain strictly bounded (~3.5 MiB max).
 */
const buildReferencePrefix = (
  reference: ReadonlyArray<TimeInterval>,
  maxMs: number,
): ReferencePrefix => {
  const safeMaxMs = Math.max(
    0,
    Math.min(MAX_ESTIMATOR_SPAN_MS, Number.isFinite(maxMs) ? Math.round(maxMs) : 0),
  );

  const numBins = Math.max(1, Math.ceil(safeMaxMs / BIN_MS) + 1);
  const perBin = new Float64Array(numBins);

  for (const item of reference) {
    const start = Math.max(0, Math.min(safeMaxMs, item.startMs));
    const end = Math.max(0, Math.min(safeMaxMs, item.endMs));

    if (end <= start) continue;

    const firstBin = Math.floor(start / BIN_MS);
    const lastBin = Math.min(numBins - 1, Math.floor((end - 1) / BIN_MS));

    for (let bin = firstBin; bin <= lastBin; bin += 1) {
      const binStart = bin * BIN_MS;
      const binEnd = binStart + BIN_MS;
      const overlap = Math.min(end, binEnd) - Math.max(start, binStart);

      if (overlap > 0) perBin[bin] = (perBin[bin] ?? 0) + overlap;
    }
  }

  const prefix = new Float64Array(numBins + 1);

  for (let bin = 0; bin < numBins; bin += 1) {
    prefix[bin + 1] = (prefix[bin] ?? 0) + (perBin[bin] ?? 0);
  }

  return { prefix, numBins };
};

const prefixOverlapAt = (prefix: Float64Array, numBins: number, ms: number): number => {
  if (ms <= 0) return 0;

  const exactBin = ms / BIN_MS;
  const bin = Math.floor(exactBin);

  if (bin >= numBins) return prefix[numBins] ?? 0;

  const frac = exactBin - bin;
  const base = prefix[bin] ?? 0;
  const next = prefix[bin + 1] ?? base;

  return base + (next - base) * frac;
};

const overlapWithWindows = (
  startMs: number,
  endMs: number,
  windows: ReadonlyArray<TimeInterval>,
): number => {
  let total = 0;

  for (const win of windows) {
    const s = Math.max(startMs, win.startMs);
    const e = Math.min(endMs, win.endMs);

    if (e > s) total += e - s;
  }

  return total;
};

const scoreFromOverlap = (
  overlapMs: number,
  candTotalMs: number,
  refTotalMs: number,
  source: "auto-reference" | "auto-audio",
  useF1: boolean,
): number => {
  if (candTotalMs <= 0) return 0;

  if (source === "auto-reference" && useF1 && refTotalMs > 0) {
    return (2 * overlapMs) / (candTotalMs + refTotalMs);
  }

  return overlapMs / candTotalMs;
};

interface ScaleEvaluation {
  readonly rateScale: number;
  readonly offsetMs: number;
  readonly score: number;
  readonly baselineMean: number;
  readonly baselineStd: number;
  readonly zScore: number;
}

const evaluateScale = (
  candidate: ReadonlyArray<TimeInterval>,
  reference: ReadonlyArray<TimeInterval>,
  prefix: Float64Array,
  numBins: number,
  refMaxMs: number,
  refTotalMs: number,
  rateScale: number,
  maxOffsetMs: number,
  source: "auto-reference" | "auto-audio",
  useF1: boolean,
  observedWindows: ReadonlyArray<TimeInterval> | undefined,
): ScaleEvaluation => {
  const scaled = candidate.map((item) => ({
    startMs: item.startMs * rateScale,
    endMs: item.endMs * rateScale,
  }));

  const candTotalMs = scaled.reduce((sum, item) => sum + (item.endMs - item.startMs), 0);
  const useWindows = observedWindows !== undefined && observedWindows.length > 0;

  const rawCoarse: Array<{
    readonly offsetMs: number;
    readonly overlap: number;
    readonly observedMs: number;
  }> = [];

  let maxObservedMs = 0;

  for (let offsetMs = -maxOffsetMs; offsetMs <= maxOffsetMs; offsetMs += COARSE_STEP_MS) {
    let overlap = 0;
    let observedMs = 0;

    for (const item of scaled) {
      const s = item.startMs + offsetMs;
      const e = item.endMs + offsetMs;

      if (e <= 0 || s >= refMaxMs) continue;

      const cs = Math.max(0, s);
      const ce = Math.min(refMaxMs, e);

      overlap += prefixOverlapAt(prefix, numBins, ce) - prefixOverlapAt(prefix, numBins, cs);

      if (useWindows) {
        observedMs += overlapWithWindows(cs, ce, observedWindows);
      }
    }

    if (observedMs > maxObservedMs) maxObservedMs = observedMs;
    rawCoarse.push({ offsetMs, overlap, observedMs });
  }

  const minObservedMs = Math.max(1_000, 0.6 * maxObservedMs);

  const coarseScores = rawCoarse.map((entry) => ({
    offsetMs: entry.offsetMs,
    score: useWindows
      ? entry.overlap / Math.max(entry.observedMs, minObservedMs)
      : scoreFromOverlap(entry.overlap, candTotalMs, refTotalMs, source, useF1),
  }));

  // Pick top 3 well-separated coarse peaks for exact millisecond refinement.
  const peaks: Array<{ readonly offsetMs: number; readonly score: number }> = [];

  for (const entry of coarseScores.toSorted((a, b) => b.score - a.score)) {
    if (peaks.every((peak) => Math.abs(peak.offsetMs - entry.offsetMs) >= PEAK_SEPARATION_MS)) {
      peaks.push(entry);

      if (peaks.length === 3) break;
    }
  }

  const exactScoreAt = (offsetMs: number): number => {
    const shifted: Array<TimeInterval> = [];

    for (const item of scaled) {
      const s = Math.round(item.startMs + offsetMs);
      const e = Math.round(item.endMs + offsetMs);

      if (e <= 0 || s >= refMaxMs) continue;

      const cs = Math.max(0, s);
      const ce = Math.min(refMaxMs, e);

      if (ce > cs) shifted.push({ startMs: cs, endMs: ce });
    }

    const overlap = exactOverlapMs(shifted, reference);

    if (useWindows) {
      const observedMs = exactOverlapMs(shifted, observedWindows);

      return overlap / Math.max(observedMs, minObservedMs);
    }

    return scoreFromOverlap(overlap, candTotalMs, refTotalMs, source, useF1);
  };

  let bestOffsetMs = 0;
  let bestScore = -1;

  for (const peak of peaks) {
    let fineBestOffset = peak.offsetMs;
    let fineBestScore = -1;

    const fineMin = Math.max(-maxOffsetMs, peak.offsetMs - FINE_RADIUS_MS);
    const fineMax = Math.min(maxOffsetMs, peak.offsetMs + FINE_RADIUS_MS);

    for (let offsetMs = fineMin; offsetMs <= fineMax; offsetMs += FINE_STEP_MS) {
      const score = exactScoreAt(offsetMs);

      if (score > fineBestScore) {
        fineBestScore = score;
        fineBestOffset = offsetMs;
      }
    }

    const refineMin = Math.max(-maxOffsetMs, fineBestOffset - REFINE_RADIUS_MS);
    const refineMax = Math.min(maxOffsetMs, fineBestOffset + REFINE_RADIUS_MS);

    for (let offsetMs = refineMin; offsetMs <= refineMax; offsetMs += REFINE_STEP_MS) {
      const score = exactScoreAt(offsetMs);

      if (
        score > bestScore ||
        (score === bestScore && Math.abs(offsetMs) < Math.abs(bestOffsetMs))
      ) {
        bestScore = score;
        bestOffsetMs = offsetMs;
      }
    }
  }

  // Compute off-sync background distribution excluding offsets near the best peak.
  const background = coarseScores.flatMap((entry) =>
    Math.abs(entry.offsetMs - bestOffsetMs) >= BACKGROUND_EXCLUSION_MS ? [entry.score] : [],
  );

  const sample = background.length >= 5 ? background : coarseScores.map((entry) => entry.score);
  const mean = sample.reduce((sum, value) => sum + value, 0) / Math.max(1, sample.length);

  const variance =
    sample.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(1, sample.length);

  const std = Math.sqrt(variance);
  const zScore = (bestScore - mean) / Math.max(std, 0.01);

  return {
    rateScale,
    offsetMs: bestOffsetMs,
    score: bestScore,
    baselineMean: mean,
    baselineStd: std,
    zScore,
  };
};

/**
 * Pure deterministic estimation of `{ offsetMs, rateScale }` aligning `candidateIntervals` onto
 * `referenceIntervals`. Clamps intervals to `maxTimelineMs` (hard-capped at `MAX_ESTIMATOR_SPAN_MS`)
 * before prefix allocation, applies z-score and overlap confidence gating, and suppresses
 * negligible transforms for already-synced tracks.
 */
export const estimateTimingTransform = (
  candidateIntervals: ReadonlyArray<TimeInterval>,
  referenceIntervals: ReadonlyArray<TimeInterval>,
  source: "auto-reference" | "auto-audio",
  options: EstimateOptions & { readonly useF1?: boolean } = {},
): EstimationOutcome => {
  const maxOffsetMs = Math.min(
    TIMING_OFFSET_MAX_MS,
    Math.max(1_000, Math.round(options.maxOffsetMs ?? 60_000)),
  );

  const maxTimelineMs =
    options.maxTimelineMs !== undefined && Number.isFinite(options.maxTimelineMs)
      ? Math.max(1_000, Math.min(MAX_ESTIMATOR_SPAN_MS, Math.round(options.maxTimelineMs)))
      : MAX_ESTIMATOR_SPAN_MS;

  const candidateBoundMs = Math.ceil((maxTimelineMs + maxOffsetMs) / TIMING_RATE_SCALE_MIN);
  const candidate = normalizeIntervals(candidateIntervals, candidateBoundMs);
  const reference = normalizeIntervals(referenceIntervals, maxTimelineMs);

  if (candidate.length < MIN_CUE_COUNT || reference.length < MIN_REF_COUNT) {
    return { status: "low-confidence", confidence: 0 };
  }

  const minScore = options.minScore ?? 0.55;
  const minZScore = options.minZScore ?? 2.0;
  const minConfidence = options.minConfidence ?? 0.6;
  const alreadySyncedMs = options.alreadySyncedMs ?? 120;
  const useF1 = options.useF1 ?? source === "auto-reference";

  const observedWindows =
    options.observedWindows !== undefined
      ? normalizeIntervals(options.observedWindows, maxTimelineMs)
      : undefined;

  const firstCandidate = candidate[0];
  const lastCandidate = candidate.at(-1);
  const lastReference = reference.at(-1);

  if (firstCandidate === undefined || lastCandidate === undefined || lastReference === undefined) {
    return { status: "low-confidence", confidence: 0 };
  }

  const candidateSpanMs = lastCandidate.endMs - firstCandidate.startMs;

  const refMaxMs = Math.min(
    maxTimelineMs,
    Math.max(lastReference.endMs + 1_000, observedWindows?.at(-1)?.endMs ?? 0),
  );

  const refTotalMs = totalDurationMs(reference);
  const { prefix, numBins } = buildReferencePrefix(reference, refMaxMs);

  const scales =
    candidateSpanMs >= MIN_RATE_SPAN_MS ? (options.rateScales ?? RATE_SCALE_CANDIDATES) : [1];

  const evaluations = scales.map((rateScale) =>
    evaluateScale(
      candidate,
      reference,
      prefix,
      numBins,
      refMaxMs,
      refTotalMs,
      rateScale,
      maxOffsetMs,
      source,
      useF1,
      observedWindows,
    ),
  );

  const unity = evaluations.find((item) => item.rateScale === 1) ?? evaluations[0];

  if (unity === undefined) return { status: "low-confidence", confidence: 0 };

  let chosen = unity;

  for (const candidateEval of evaluations) {
    if (candidateEval.rateScale === 1) continue;

    if (
      candidateEval.score > unity.score + RATE_SCALE_MARGIN &&
      candidateEval.score > chosen.score
    ) {
      chosen = candidateEval;
    }
  }

  const lift = Math.max(0, chosen.score - chosen.baselineMean);
  const liftScore = clamp01(lift / 0.2);
  const sharpness = clamp01((chosen.zScore - 1.5) / 4.5);

  const confidence =
    Math.round((0.45 * chosen.score + 0.3 * liftScore + 0.25 * sharpness) * 1000) / 1000;

  if (chosen.score < minScore || chosen.zScore < minZScore || confidence < minConfidence) {
    return { status: "low-confidence", confidence };
  }

  const clampedOffset = Math.max(
    TIMING_OFFSET_MIN_MS,
    Math.min(TIMING_OFFSET_MAX_MS, Math.round(chosen.offsetMs)),
  );

  if (chosen.rateScale === 1 && Math.abs(clampedOffset) < alreadySyncedMs) {
    return { status: "already-synced", confidence, offsetMs: clampedOffset };
  }

  const transform: TimingTransform =
    chosen.rateScale === 1
      ? { offsetMs: clampedOffset, source, confidence }
      : {
          offsetMs: clampedOffset,
          rateScale: Number(chosen.rateScale.toFixed(6)),
          source,
          confidence,
        };

  return {
    status: "estimated",
    transform,
    score: chosen.score,
    zScore: chosen.zScore,
  };
};

const readEmbeddedTextReference = Effect.fn("Subtitles.readEmbeddedTextReference")(function* (
  file: CheckedMediaFile,
  streamIndex: number,
  codec: string,
  maxTimelineMs: number,
) {
  const tools = yield* MediaTools.Service;

  const running = yield* tools.startFfmpegPiped(
    [
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-copyts",
      "-i",
      file.path,
      "-map",
      `0:${String(streamIndex)}`,
      "-c:s",
      textStyle(codec) === "styled" ? "copy" : "ass",
      "-f",
      "ass",
      "pipe:3",
    ],
    undefined,
    { background: true },
  );

  const script = yield* Effect.tryPromise({
    try: () => readWithin(running.output, MAX_REFERENCE_BYTES),
    catch: () => undefined,
  });

  if (script === undefined) return EMPTY_INTERVALS;

  yield* running.exit.pipe(Effect.ignore);

  return parseAssDialogueIntervals(script, finiteStartOffsetMs(file.probe.startSeconds), {
    excludeNonDialogue: true,
    maxTimelineMs,
  });
}, Effect.scoped);

const readEmbeddedBitmapReference = Effect.fn("Subtitles.readEmbeddedBitmapReference")(function* (
  file: CheckedMediaFile,
  streamIndex: number,
  codec: string,
  maxTimelineMs: number,
) {
  const tools = yield* MediaTools.Service;

  const listing = yield* tools.ffprobeUntil(
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-select_streams",
      String(streamIndex),
      "-show_entries",
      "packet=pts_time,duration_time,size",
      "-of",
      "compact=p=0",
      file.path,
    ],
    (text) => text.length >= MAX_REFERENCE_BYTES,
  );

  if (listing.length >= MAX_REFERENCE_BYTES) return EMPTY_INTERVALS;

  const packets = parseBitmapPackets(
    listing,
    finiteStartOffsetMs(file.probe.startSeconds),
    maxTimelineMs,
  );

  return bitmapPacketsToIntervals(packets, codec, maxTimelineMs);
});

const isCommentaryAudio = (title: string | undefined): boolean =>
  title !== undefined && /\b(?:commentary|description|descriptive|narration)\b/iu.test(title);

/** Selects the primary dialogue audio stream, skipping commentary tracks when possible. */
export const pickPrimaryAudioStream = (file: CheckedMediaFile) =>
  file.probe.audio
    .toSorted(
      (a, b) =>
        Number(isCommentaryAudio(a.title)) - Number(isCommentaryAudio(b.title)) ||
        Number(b.default) - Number(a.default) ||
        a.index - b.index,
    )
    .at(0);

const readAudioSpeechIntervals = Effect.fn("Subtitles.readAudioSpeechIntervals")(function* (
  file: CheckedMediaFile,
  streamIndex: number,
  windowStartSec: number,
  windowDurationSec: number,
) {
  const tools = yield* MediaTools.Service;

  const args = [
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-threads",
    "1",
    "-filter_threads",
    "1",
    ...(windowStartSec > 0 ? ["-ss", windowStartSec.toFixed(3)] : []),
    "-t",
    windowDurationSec.toFixed(3),
    "-protocol_whitelist",
    "file",
    "-i",
    file.path,
    "-map",
    `0:${String(streamIndex)}`,
    "-vn",
    "-sn",
    "-dn",
    "-af",
    "aresample=8000:ochl=mono:osf=s16:first_pts=0,highpass=f=250,lowpass=f=3400,silencedetect=n=-32dB:d=0.3,ametadata=mode=print:file=-",
    "-f",
    "null",
    "-",
  ];

  const metadata = yield* tools.ffmpeg(args, { timeout: Duration.seconds(60) });
  const startMs = Math.round(windowStartSec * 1000);
  const endMs = Math.round((windowStartSec + windowDurationSec) * 1000);
  const silences = parseSilenceIntervals(metadata, startMs, endMs);

  return invertSilenceToSpeech(silences, startMs, endMs);
});

const pickEmbeddedReference = (file: CheckedMediaFile) =>
  file.probe.subtitles
    .filter((track) => !track.forced && (burnableText(track.codec) || track.kind === "bitmap"))
    .toSorted(
      (a, b) =>
        Number(a.kind === "bitmap") - Number(b.kind === "bitmap") ||
        Number(b.default) - Number(a.default) ||
        Number(b.language === "eng" || b.language === "en") -
          Number(a.language === "eng" || a.language === "en"),
    )
    .at(0);

/**
 * Estimates a non-destructive timeline transform aligning WebVTT `vtt` to `file`. Filters
 * non-dialogue SDH cues before scoring, prefers an embedded subtitle reference when present, and
 * falls back to speech-band-filtered `ffmpeg silencedetect` windows on the primary audio stream.
 */
export const estimateSubtitleTiming = Effect.fn("Subtitles.estimateSubtitleTiming")(function* (
  file: CheckedMediaFile,
  vtt: string,
  options: EstimateOptions = {},
): Effect.fn.Return<EstimationOutcome, never, MediaTools.Service | MediaConfig.Service> {
  const config = yield* MediaConfig.Service;
  const timeout = Duration.min(config.fileScanTimeout, Duration.seconds(45));

  const maxOffsetMs = Math.min(
    TIMING_OFFSET_MAX_MS,
    Math.max(1_000, Math.round(options.maxOffsetMs ?? 60_000)),
  );

  const durationMs =
    Number.isFinite(file.probe.durationSeconds) && file.probe.durationSeconds > 0
      ? Math.round(file.probe.durationSeconds * 1000)
      : MAX_ESTIMATOR_SPAN_MS;

  const defaultTimelineMs = Math.min(MAX_ESTIMATOR_SPAN_MS, durationMs + maxOffsetMs);

  const maxTimelineMs =
    options.maxTimelineMs !== undefined && Number.isFinite(options.maxTimelineMs)
      ? Math.max(1_000, Math.min(MAX_ESTIMATOR_SPAN_MS, Math.round(options.maxTimelineMs)))
      : defaultTimelineMs;

  const candidateBoundMs = Math.ceil((maxTimelineMs + maxOffsetMs) / TIMING_RATE_SCALE_MIN);

  const candidate = normalizeIntervals(
    parseWebVttCueIntervals(vtt, {
      excludeNonDialogue: true,
      maxTimelineMs: candidateBoundMs,
    }),
    candidateBoundMs,
  );

  if (candidate.length < MIN_CUE_COUNT) {
    return { status: "low-confidence", confidence: 0 };
  }

  const embedded = pickEmbeddedReference(file);

  if (embedded !== undefined) {
    const referenceOption = yield* (
      embedded.kind === "bitmap"
        ? readEmbeddedBitmapReference(file, embedded.index, embedded.codec, maxTimelineMs)
        : readEmbeddedTextReference(file, embedded.index, embedded.codec, maxTimelineMs)
    ).pipe(Effect.timeout(timeout), Effect.option);

    if (Option.isSome(referenceOption) && referenceOption.value.length >= MIN_REF_COUNT) {
      const outcome = estimateTimingTransform(candidate, referenceOption.value, "auto-reference", {
        ...options,
        maxOffsetMs,
        maxTimelineMs,
        useF1: embedded.kind !== "bitmap",
      });

      if (outcome.status !== "low-confidence") return outcome;
    }
  }

  const audioTrack = pickPrimaryAudioStream(file);

  if (
    audioTrack === undefined ||
    !Number.isFinite(file.probe.durationSeconds) ||
    file.probe.durationSeconds < 5
  ) {
    return { status: "low-confidence", confidence: 0 };
  }

  const windows = planAudioWindows(file.probe.durationSeconds, candidate);

  if (windows.length === 0) return { status: "low-confidence", confidence: 0 };

  const speech: Array<TimeInterval> = [];
  const observedWindows: Array<TimeInterval> = [];

  for (const win of windows) {
    const windowSpeech = yield* readAudioSpeechIntervals(
      file,
      audioTrack.index,
      win.startSec,
      win.durationSec,
    ).pipe(Effect.timeout(timeout), Effect.option);

    if (Option.isSome(windowSpeech)) {
      speech.push(...windowSpeech.value);
      observedWindows.push({
        startMs: Math.round(win.startSec * 1000),
        endMs: Math.round((win.startSec + win.durationSec) * 1000),
      });
    }
  }

  if (speech.length < MIN_REF_COUNT || observedWindows.length === 0) {
    return { status: "low-confidence", confidence: 0 };
  }

  return estimateTimingTransform(candidate, speech, "auto-audio", {
    ...options,
    maxOffsetMs,
    maxTimelineMs,
    observedWindows,
  });
});
