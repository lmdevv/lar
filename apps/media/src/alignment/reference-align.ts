import { Effect, Option } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { type WebVttCue, parseWebVtt } from "./webvtt.ts";

/** One speech/subtitle display interval in milliseconds. */
export interface TimeInterval {
  readonly startMs: number;
  readonly endMs: number;
}

/** Tunable thresholds for reference-track interval overlap alignment. */
export interface ReferenceAlignOptions {
  readonly maxShiftMs?: number;
  readonly minOverlapRatio?: number;
}

/** Outcome of aligning subtitle cues against embedded reference intervals. */
export type ReferenceAlignmentResult =
  | {
      readonly aligned: true;
      readonly offsetMs: number;
      readonly scale: number;
      readonly overlapRatio: number;
      readonly cues: ReadonlyArray<WebVttCue>;
    }
  | {
      readonly aligned: false;
      readonly reason: "empty-input" | "low-overlap";
      readonly overlapRatio: number;
      readonly cues: ReadonlyArray<WebVttCue>;
    };

const DEFAULT_MAX_SHIFT_MS = 120_000;

const DEFAULT_MIN_OVERLAP_RATIO = 0.35;

const MIN_CUE_MS = 100;

const BACKGROUND_OFFSETS_MS: ReadonlyArray<number> = [
  -53_000, -37_000, -25_000, -17_000, -11_000, -7000, -4000, 4000, 7000, 11_000, 17_000, 25_000,
  37_000, 53_000,
];

/** Common cinema / PAL / NTSC framerate conversion ratios in addition to 1.0. */
const CANDIDATE_SCALES: ReadonlyArray<number> = [
  1.0,
  23.976 / 25,
  25 / 23.976,
  24 / 25,
  25 / 24,
  23.976 / 24,
  24 / 23.976,
];

const mergeIntervals = (intervals: ReadonlyArray<TimeInterval>): ReadonlyArray<TimeInterval> => {
  const valid = intervals
    .filter(
      (item) =>
        Number.isFinite(item.startMs) && Number.isFinite(item.endMs) && item.endMs > item.startMs,
    )
    .toSorted((a, b) => a.startMs - b.startMs);

  const merged: Array<TimeInterval> = [];

  for (const item of valid) {
    const prev = merged.at(-1);

    if (prev !== undefined && item.startMs <= prev.endMs) {
      merged[merged.length - 1] = {
        startMs: prev.startMs,
        endMs: Math.max(prev.endMs, item.endMs),
      };
    } else {
      merged.push(item);
    }
  }

  return merged;
};

/** Exact O(C + R) two-pointer overlap between sorted disjoint cue and reference intervals. */
const computeTotalOverlapMs = (
  cueIntervals: ReadonlyArray<TimeInterval>,
  refs: ReadonlyArray<TimeInterval>,
  scale: number,
  offsetMs: number,
): number => {
  let overlap = 0;
  let refIdx = 0;

  for (const cue of cueIntervals) {
    const cStart = cue.startMs * scale + offsetMs;
    const cEnd = cue.endMs * scale + offsetMs;

    if (cEnd <= 0 || cEnd <= cStart) continue;

    while (refIdx < refs.length && (refs[refIdx]?.endMs ?? 0) <= cStart) {
      refIdx += 1;
    }

    let scan = refIdx;

    while (scan < refs.length) {
      const ref = refs[scan];

      if (ref === undefined || ref.startMs >= cEnd) break;
      const start = Math.max(cStart, ref.startMs);
      const end = Math.min(cEnd, ref.endMs);

      if (end > start) overlap += end - start;
      scan += 1;
    }
  }

  return overlap;
};

const standsAboveBackground = (
  cueIntervals: ReadonlyArray<TimeInterval>,
  refs: ReadonlyArray<TimeInterval>,
  scale: number,
  bestOffset: number,
  bestRatio: number,
  totalCueMs: number,
): boolean => {
  const bgRatios = BACKGROUND_OFFSETS_MS.map(
    (delta) => computeTotalOverlapMs(cueIntervals, refs, scale, bestOffset + delta) / totalCueMs,
  );

  const mean = bgRatios.reduce((sum, ratio) => sum + ratio, 0) / bgRatios.length;

  const variance =
    bgRatios.reduce((sum, ratio) => sum + (ratio - mean) * (ratio - mean), 0) / bgRatios.length;

  const std = Math.sqrt(variance);
  const lift = bestRatio - mean;
  const zScore = std > 1e-6 ? lift / std : lift > 0 ? Number.POSITIVE_INFINITY : 0;

  return lift >= 0.08 && (zScore >= 2.0 || lift >= 0.15);
};

const COARSE_BIN_MS = 250;

interface ShiftSearchResult {
  readonly offsetMs: number;
  readonly overlapMs: number;
}

const findBestShiftForScale = (
  cueIntervals: ReadonlyArray<TimeInterval>,
  refs: ReadonlyArray<TimeInterval>,
  scale: number,
  maxShiftMs: number,
): ShiftSearchResult => {
  const votes = new Map<number, number>();
  // Sample up to 300 evenly distributed cues for coarse histogram voting so feature films stay fast.
  const step = Math.max(1, Math.floor(cueIntervals.length / 300));

  for (let i = 0; i < cueIntervals.length; i += step) {
    const cue = cueIntervals[i];

    if (cue === undefined) continue;
    const scaledStart = cue.startMs * scale;

    for (const ref of refs) {
      const diff = ref.startMs - scaledStart;

      if (Math.abs(diff) > maxShiftMs) continue;
      const bin = Math.round(diff / COARSE_BIN_MS) * COARSE_BIN_MS;
      votes.set(bin, (votes.get(bin) ?? 0) + 1);
    }
  }

  const candidateOffsets = new Set<number>([0]);

  const topBins = [...votes.entries()].toSorted((a, b) => b[1] - a[1]).slice(0, 16);

  for (const [bin] of topBins) candidateOffsets.add(bin);

  let bestOffset = 0;
  let bestOverlap = computeTotalOverlapMs(cueIntervals, refs, scale, 0);

  for (const offset of candidateOffsets) {
    const overlap = computeTotalOverlapMs(cueIntervals, refs, scale, offset);

    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestOffset = offset;
    }
  }

  // Medium refinement around best coarse offset (±300 ms in 25 ms steps).
  const mediumCenter = bestOffset;

  for (let delta = -300; delta <= 300; delta += 25) {
    const candidate = mediumCenter + delta;

    if (Math.abs(candidate) > maxShiftMs) continue;
    const overlap = computeTotalOverlapMs(cueIntervals, refs, scale, candidate);

    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestOffset = candidate;
    }
  }

  // Fine refinement (±30 ms in 5 ms steps).
  const fineCenter = bestOffset;

  for (let delta = -30; delta <= 30; delta += 5) {
    const candidate = fineCenter + delta;

    if (Math.abs(candidate) > maxShiftMs) continue;
    const overlap = computeTotalOverlapMs(cueIntervals, refs, scale, candidate);

    if (overlap > bestOverlap) {
      bestOverlap = overlap;
      bestOffset = candidate;
    }
  }

  return { offsetMs: Math.round(bestOffset), overlapMs: bestOverlap };
};

/**
 * Aligns downloaded subtitle cues against speech/subtitle intervals from an embedded reference
 * track using global shift + optional PAL/NTSC framerate-drift overlap optimization.
 */
export const alignCuesToIntervals = (
  cues: ReadonlyArray<WebVttCue>,
  referenceIntervals: ReadonlyArray<TimeInterval>,
  options: ReferenceAlignOptions = {},
): ReferenceAlignmentResult => {
  const maxShiftMs = options.maxShiftMs ?? DEFAULT_MAX_SHIFT_MS;
  const minOverlapRatio = options.minOverlapRatio ?? DEFAULT_MIN_OVERLAP_RATIO;
  const refs = mergeIntervals(referenceIntervals);

  const cueIntervals = mergeIntervals(
    cues.map((cue): TimeInterval => ({ startMs: cue.startMs, endMs: cue.endMs })),
  );

  if (cueIntervals.length === 0 || refs.length === 0) {
    return { aligned: false, reason: "empty-input", overlapRatio: 0, cues };
  }

  const totalCueMs = cueIntervals.reduce((sum, cue) => sum + (cue.endMs - cue.startMs), 0);

  if (totalCueMs <= 0) {
    return { aligned: false, reason: "empty-input", overlapRatio: 0, cues };
  }

  const unitResult = findBestShiftForScale(cueIntervals, refs, 1.0, maxShiftMs);
  let bestScale = 1.0;
  let bestOffset = unitResult.offsetMs;
  let bestOverlap = unitResult.overlapMs;

  // Only adopt a non-1.0 framerate scale when it beats 1.0 by at least 5% relative overlap.
  for (const scale of CANDIDATE_SCALES) {
    if (scale === 1.0) continue;
    const candidate = findBestShiftForScale(cueIntervals, refs, scale, maxShiftMs);

    if (candidate.overlapMs > bestOverlap * 1.05) {
      bestScale = scale;
      bestOffset = candidate.offsetMs;
      bestOverlap = candidate.overlapMs;
    }
  }

  const overlapRatio = bestOverlap / totalCueMs;

  if (
    overlapRatio < minOverlapRatio ||
    !standsAboveBackground(cueIntervals, refs, bestScale, bestOffset, overlapRatio, totalCueMs)
  ) {
    return { aligned: false, reason: "low-overlap", overlapRatio, cues };
  }

  const shifted = cues
    .flatMap((cue, originalIndex) => {
      const shiftedStart = Math.round(cue.startMs * bestScale + bestOffset);
      const shiftedEnd = Math.round(cue.endMs * bestScale + bestOffset);

      return shiftedEnd > 0 ? [{ cue, originalIndex, shiftedStart, shiftedEnd }] : [];
    })
    .toSorted((a, b) => a.shiftedStart - b.shiftedStart || a.originalIndex - b.originalIndex);

  if (shifted.length === 0) {
    return { aligned: false, reason: "low-overlap", overlapRatio, cues };
  }

  const alignedCues: Array<WebVttCue> = [];
  let priorOrigEndMs: number | null = null;

  for (const entry of shifted) {
    let startMs = Math.max(0, entry.shiftedStart);
    let endMs = Math.max(startMs + MIN_CUE_MS, entry.shiftedEnd);
    const prev = alignedCues.at(-1);

    if (prev !== undefined) {
      if (startMs < prev.startMs) {
        startMs = prev.startMs;

        if (endMs < startMs + MIN_CUE_MS) {
          endMs = startMs + MIN_CUE_MS;
        }
      }

      const origOverlapped = priorOrigEndMs !== null && entry.cue.startMs < priorOrigEndMs;

      if (!origOverlapped && prev.endMs > startMs && startMs >= prev.startMs + MIN_CUE_MS) {
        alignedCues[alignedCues.length - 1] = {
          ...prev,
          endMs: startMs,
        };
      }
    }

    alignedCues.push({
      ...entry.cue,
      startMs,
      endMs,
    });
    priorOrigEndMs = entry.cue.endMs;
  }

  return {
    aligned: true,
    offsetMs: bestOffset,
    scale: bestScale,
    overlapRatio,
    cues: alignedCues,
  };
};

/** One parsed subtitle packet from ffprobe packet metadata. */
export interface RawSubtitlePacket {
  readonly ptsSeconds: number;
  readonly durationSeconds: number | null;
  readonly sizeBytes: number | null;
}

const DEFAULT_BITMAP_CUE_MS = 2500;

const MAX_BITMAP_CUE_MS = 12_000;

const PGS_CLEAR_PACKET_MAX_BYTES = 64;

const PGS_DISPLAY_SET_WINDOW_MS = 50;

const MAX_PROBE_BYTES = 4 * 1024 * 1024;

const MAX_PROBE_ALLOC = MAX_PROBE_BYTES * 8;

const MAX_PACKETS = 50_000;

const HARDENED_FFMPEG_INPUT = [
  "-hide_banner",
  "-nostdin",
  "-v",
  "error",
  "-threads",
  "1",
  "-filter_threads",
  "1",
  "-max_alloc",
  String(MAX_PROBE_ALLOC),
  "-protocol_whitelist",
  "file",
] as const;

const HARDENED_FFPROBE_INPUT = [
  "-v",
  "error",
  "-threads",
  "1",
  "-max_alloc",
  String(MAX_PROBE_ALLOC),
  "-protocol_whitelist",
  "file",
] as const;

const parseOptionalNumber = (raw: string | undefined): number | null => {
  if (raw === undefined || raw === "" || raw === "N/A") return null;
  const value = Number(raw);

  return Number.isFinite(value) ? value : null;
};

const parseCompactPacketLine = (line: string): RawSubtitlePacket | null => {
  if (line.trim() === "") return null;

  let ptsSeconds: number | null = null;
  let durationSeconds: number | null = null;
  let sizeBytes: number | null = null;

  for (const field of line.split("|")) {
    const eq = field.indexOf("=");

    if (eq <= 0) continue;
    const key = field.slice(0, eq).trim();
    const val = field.slice(eq + 1).trim();

    if (key === "pts_time") ptsSeconds = parseOptionalNumber(val);
    else if (key === "duration_time") durationSeconds = parseOptionalNumber(val);
    else if (key === "size") sizeBytes = parseOptionalNumber(val);
  }

  if (ptsSeconds === null) return null;

  return {
    ptsSeconds,
    durationSeconds: durationSeconds !== null && durationSeconds > 0 ? durationSeconds : null,
    sizeBytes: sizeBytes !== null && sizeBytes >= 0 ? sizeBytes : null,
  };
};

interface NormalizedBitmapPacket {
  readonly startMs: number;
  readonly durationMs: number | null;
  readonly sizeBytes: number | null;
}

const coalescePgsDisplaySets = (
  packets: ReadonlyArray<NormalizedBitmapPacket>,
): ReadonlyArray<NormalizedBitmapPacket> => {
  const coalesced: Array<{
    startMs: number;
    durationMs: number | null;
    sizeBytes: number | null;
  }> = [];

  for (const packet of packets) {
    const current = coalesced.at(-1);

    if (
      current !== undefined &&
      current.durationMs === null &&
      packet.durationMs === null &&
      packet.startMs - current.startMs < PGS_DISPLAY_SET_WINDOW_MS
    ) {
      if (packet.sizeBytes !== null) {
        current.sizeBytes = (current.sizeBytes ?? 0) + packet.sizeBytes;
      }
    } else {
      coalesced.push({
        startMs: packet.startMs,
        durationMs: packet.durationMs,
        sizeBytes: packet.sizeBytes,
      });
    }
  }

  return coalesced;
};

/**
 * Converts raw bitmap subtitle packets (e.g. Blu-ray PGS display/clear packet pairs or DVD VobSub
 * packets with explicit durations) into normalized timeline intervals relative to `startOffsetSeconds`.
 */
export const bitmapPacketsToIntervals = (
  packets: ReadonlyArray<RawSubtitlePacket>,
  startOffsetSeconds: number = 0,
  codec: string = "",
): ReadonlyArray<TimeInterval> => {
  const normalized: ReadonlyArray<NormalizedBitmapPacket> = packets
    .flatMap((packet): ReadonlyArray<NormalizedBitmapPacket> => {
      if (!Number.isFinite(packet.ptsSeconds)) return [];
      const rawStartMs = Math.round((packet.ptsSeconds - startOffsetSeconds) * 1000);

      if (rawStartMs < 0) return [];
      const startMs = rawStartMs === 0 ? 0 : rawStartMs;

      const rawDurationMs =
        packet.durationSeconds !== null &&
        Number.isFinite(packet.durationSeconds) &&
        packet.durationSeconds > 0
          ? Math.round(packet.durationSeconds * 1000)
          : null;

      // Treat non-positive or unbounded packet durations (e.g. UINT32_MAX ms from MKV VobSub) as unknown.
      const durationMs =
        rawDurationMs !== null && rawDurationMs > 0 && rawDurationMs <= MAX_BITMAP_CUE_MS
          ? rawDurationMs
          : null;

      return [
        {
          startMs,
          durationMs,
          sizeBytes: packet.sizeBytes,
        },
      ];
    })
    .toSorted((a, b) => a.startMs - b.startMs);

  const isPgs = codec.toLowerCase().includes("pgs");
  const events = isPgs ? coalescePgsDisplaySets(normalized) : normalized;
  const intervals: Array<TimeInterval> = [];
  let openStartMs: number | null = null;

  for (const packet of events) {
    if (packet.durationMs !== null) {
      if (openStartMs !== null) {
        const endMs = Math.min(packet.startMs, openStartMs + DEFAULT_BITMAP_CUE_MS);

        if (endMs > openStartMs) intervals.push({ startMs: openStartMs, endMs });
        openStartMs = null;
      }

      intervals.push({ startMs: packet.startMs, endMs: packet.startMs + packet.durationMs });
      continue;
    }

    const isClearBySize =
      isPgs && packet.sizeBytes !== null && packet.sizeBytes <= PGS_CLEAR_PACKET_MAX_BYTES;

    if (openStartMs !== null) {
      if (
        isClearBySize ||
        (packet.sizeBytes === null && isPgs && packet.startMs - openStartMs <= MAX_BITMAP_CUE_MS)
      ) {
        const endMs = Math.min(packet.startMs, openStartMs + MAX_BITMAP_CUE_MS);

        if (endMs > openStartMs) intervals.push({ startMs: openStartMs, endMs });
        openStartMs = null;
      } else {
        const endMs = Math.min(packet.startMs, openStartMs + DEFAULT_BITMAP_CUE_MS);

        if (endMs > openStartMs) intervals.push({ startMs: openStartMs, endMs });
        openStartMs = packet.startMs;
      }
    } else if (!isClearBySize) {
      openStartMs = packet.startMs;
    }
  }

  if (openStartMs !== null) {
    intervals.push({ startMs: openStartMs, endMs: openStartMs + DEFAULT_BITMAP_CUE_MS });
  }

  return intervals;
};

const referenceTrackPriority = (track: CheckedMediaFile["probe"]["subtitles"][number]): number =>
  (track.kind === "text" ? 2 : 0) + (track.forced ? 0 : 1);

/** Extracts speech intervals from a media file's best embedded text or bitmap subtitle stream. */
export const extractReferenceIntervals = Effect.fn("ReferenceAlign.extractReferenceIntervals")(
  function* (file: CheckedMediaFile) {
    const tools = yield* MediaTools.Service;
    const config = yield* MediaConfig.Service;

    if (file.probe.subtitles.length === 0) return Option.none<ReadonlyArray<TimeInterval>>();

    // Prefer non-forced text tracks, then forced text, then non-forced bitmap, then forced bitmap.
    const ranked = file.probe.subtitles.toSorted(
      (a, b) => referenceTrackPriority(b) - referenceTrackPriority(a),
    );

    for (const track of ranked) {
      if (track.kind === "text") {
        const vtt = yield* tools
          .ffmpeg(
            [
              ...HARDENED_FFMPEG_INPUT,
              "-i",
              file.path,
              "-map",
              `0:${String(track.index)}`,
              "-c:s",
              "webvtt",
              "-f",
              "webvtt",
              "pipe:1",
            ],
            { timeout: config.fileScanTimeout },
          )
          .pipe(Effect.option);

        if (Option.isSome(vtt)) {
          const intervals = parseWebVtt(vtt.value).cues.map((cue): TimeInterval => ({
            startMs: cue.startMs,
            endMs: cue.endMs,
          }));

          if (intervals.length > 0) return Option.some<ReadonlyArray<TimeInterval>>(intervals);
        }
      } else {
        const raw = yield* tools
          .ffprobeUntil(
            [
              ...HARDENED_FFPROBE_INPUT,
              "-select_streams",
              String(track.index),
              "-show_entries",
              "packet=pts_time,duration_time,size",
              "-of",
              "compact=p=0",
              file.path,
            ],
            (stdout) => stdout.length >= MAX_PROBE_BYTES,
            { timeout: config.fileScanTimeout },
          )
          .pipe(Effect.option);

        if (Option.isSome(raw) && raw.value.length < MAX_PROBE_BYTES) {
          const lines = raw.value.split("\n", MAX_PACKETS + 1);

          if (lines.length <= MAX_PACKETS) {
            const packets = lines.flatMap((line) => {
              const parsed = parseCompactPacketLine(line);

              return parsed === null ? [] : [parsed];
            });

            const intervals = bitmapPacketsToIntervals(
              packets,
              file.probe.startSeconds,
              track.codec,
            );

            if (intervals.length > 0) return Option.some<ReadonlyArray<TimeInterval>>(intervals);
          }
        }
      }
    }

    return Option.none<ReadonlyArray<TimeInterval>>();
  },
);
