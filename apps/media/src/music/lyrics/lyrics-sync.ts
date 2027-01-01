/**
 * Vocal-band activity auto-sync for LRCLIB synced lyrics. Reuses the pure-TS FFT cross-correlation
 * and confidence-gating core (`signal-align.ts`) against a center-channel mono vocal-band
 * (`200–3800 Hz`) activity envelope extracted via ffmpeg. Local sidecar and embedded lyrics never
 * pass through this module.
 */
import { type LrclibLyricSet, LyricBody, type LyricLine } from "@lar-media/contracts/models/music";
import { Array as Arr, Duration, Effect, Option } from "effect";

import type * as MediaTools from "../../media/media-tools.ts";
import {
  type ActivityInterval,
  type AlignOptions,
  type AlignmentResult,
  alignSignalToIntervals,
} from "../../subtitles/signal-align.ts";
import { extractAudioActivity } from "../../subtitles/subtitle-sync.ts";
import { consistentLine } from "./lyric-body.ts";

/** Result of attempting vocal-band alignment on LRCLIB lyric sets. */
export interface LyricsSyncOutcome {
  readonly sets: Arr.NonEmptyReadonlyArray<LrclibLyricSet>;
  readonly alignment: AlignmentResult;
}

const VOCAL_SAMPLE_RATE = 8000;

const VOCAL_STEP_MS = 20;

const MAX_TRACK_DURATION_SECONDS = 1800;

const VOCAL_TIMEOUT = Duration.seconds(30);

/** Maximum allowed shift for LRCLIB synced lyrics (±15 seconds). */
const LYRICS_MAX_OFFSET_MS = 15_000;

/** Minimum shift worth rewriting timestamps (150 ms). */
const LYRICS_MIN_APPLY_OFFSET_MS = 150;

const MIN_ESTIMATED_LINE_MS = 400;

const MIN_TEXT_DURATION_MS = 900;

const MAX_TEXT_DURATION_MS = 3200;

const MS_PER_CHAR = 90;

const INTER_LINE_GAP_MS = 150;

const isNonVocalMarker = (text: string): boolean => {
  const trimmed = text.trim();

  if (trimmed === "") return true;

  if (/^[♪♫♬….\s-]+$/u.test(trimmed)) return true;

  return /^(?:\[|\()?(?:instrumental|music|interlude|outro|intro)(?:\]|\))?$/iu.test(trimmed);
};

/** Extracts estimated vocal activity intervals from synced lyric lines. */
export const lyricLineIntervals = (
  lines: ReadonlyArray<LyricLine>,
): ReadonlyArray<ActivityInterval> => {
  const intervals: Array<ActivityInterval> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line === undefined || isNonVocalMarker(line.text)) continue;

    const startMs = line.startMs;
    let endMs: number;

    if (line.endMs !== null && line.endMs > startMs) {
      endMs = line.endMs;
    } else if (line.words !== null) {
      const lastWord = line.words.at(-1);

      const wordEnd =
        lastWord === undefined
          ? startMs + MIN_TEXT_DURATION_MS
          : (lastWord.endMs ?? lastWord.startMs + 500);

      endMs = Math.max(startMs + MIN_ESTIMATED_LINE_MS, wordEnd);
    } else {
      const estimatedDuration = Math.min(
        MAX_TEXT_DURATION_MS,
        Math.max(MIN_TEXT_DURATION_MS, line.text.trim().length * MS_PER_CHAR),
      );

      const next = lines[i + 1];

      const maxBeforeNext =
        next !== undefined && next.startMs > startMs
          ? Math.max(startMs + MIN_ESTIMATED_LINE_MS, next.startMs - INTER_LINE_GAP_MS)
          : startMs + estimatedDuration;

      endMs = Math.min(startMs + estimatedDuration, maxBeforeNext);
    }

    if (endMs > startMs) intervals.push({ startMs, endMs });
  }

  return intervals;
};

/** Shifts all line and word timestamps by `offsetMs`, preserving monotonic line/word invariants. */
export const shiftSyncedLines = (
  lines: Arr.NonEmptyReadonlyArray<LyricLine>,
  offsetMs: number,
): Arr.NonEmptyReadonlyArray<LyricLine> => {
  const delta = Math.round(offsetMs);

  return Arr.map(lines, (line): LyricLine => {
    const startMs = Math.max(0, Math.round(line.startMs + delta));
    const endMs = line.endMs === null ? null : Math.max(startMs, Math.round(line.endMs + delta));

    const words =
      line.words === null
        ? null
        : (() => {
            let cursor = startMs;

            return Arr.map(line.words, (word) => {
              const rawStart = Math.max(cursor, Math.round(word.startMs + delta));
              const wordStart = endMs !== null ? Math.min(rawStart, endMs) : rawStart;

              cursor = wordStart;

              const wordEnd =
                word.endMs === null
                  ? null
                  : Math.max(
                      wordStart,
                      endMs !== null
                        ? Math.min(Math.round(word.endMs + delta), endMs)
                        : Math.round(word.endMs + delta),
                    );

              return { text: word.text, startMs: wordStart, endMs: wordEnd };
            });
          })();

    return consistentLine({
      text: line.text,
      startMs,
      endMs,
      words,
      voice: line.voice,
    });
  });
};

/** Shifts every `Synced` lyric set in `sets` by `offsetMs`; leaves `Plain` sets unchanged. */
export const shiftSyncedSets = (
  sets: Arr.NonEmptyReadonlyArray<LrclibLyricSet>,
  offsetMs: number,
): Arr.NonEmptyReadonlyArray<LrclibLyricSet> =>
  Arr.map(sets, (set): LrclibLyricSet =>
    LyricBody.guards.Synced(set.body)
      ? {
          kind: set.kind,
          lang: set.lang,
          origin: set.origin,
          body: LyricBody.cases.Synced.make({ lines: shiftSyncedLines(set.body.lines, offsetMs) }),
        }
      : set,
  );

const skippedAlignment: AlignmentResult = {
  status: "skipped-low-confidence",
  transform: "none",
  offsetMs: 0,
  rateScale: 1,
  splits: [],
  confidence: 0,
  baselineScore: 0,
  alignedScore: 0,
};

/**
 * Aligns synced LRCLIB lyric sets to the local audio file at `trackPath` using a center-mixed
 * vocal-band (`200–3800 Hz`) envelope and strict confidence gating. Returns the original `sets`
 * untouched whenever confidence is insufficient, audio is undecodable, or the shift is trivial.
 */
export const syncLrclibSets = Effect.fn("LyricsSync.syncLrclibSets")(function* (
  trackPath: string,
  sets: Arr.NonEmptyReadonlyArray<LrclibLyricSet>,
  options: AlignOptions = {},
): Effect.fn.Return<LyricsSyncOutcome, never, MediaTools.Service> {
  const primary =
    sets.find((set) => set.kind === "main" && LyricBody.guards.Synced(set.body)) ??
    sets.find((set) => LyricBody.guards.Synced(set.body));

  if (primary === undefined || !LyricBody.guards.Synced(primary.body)) {
    return { sets, alignment: skippedAlignment };
  }

  const intervals = lyricLineIntervals(primary.body.lines);
  const minCues = options.minCues ?? 4;

  if (intervals.length < minCues) {
    return { sets, alignment: skippedAlignment };
  }

  // `ochl=mono` downmixes stereo as center-channel `(L + R) / 2` and passes mono through unchanged.
  const activity = yield* extractAudioActivity({
    path: trackPath,
    audioMap: "0:a:0",
    filterGraph: `aresample=${String(VOCAL_SAMPLE_RATE)}:ochl=mono:osf=s16:first_pts=0,highpass=f=200,lowpass=f=3800`,
    sampleRate: VOCAL_SAMPLE_RATE,
    stepMs: VOCAL_STEP_MS,
    maxDurationSeconds: MAX_TRACK_DURATION_SECONDS,
    timeout: VOCAL_TIMEOUT,
  });

  if (Option.isNone(activity)) {
    return { sets, alignment: skippedAlignment };
  }

  const alignment = alignSignalToIntervals(
    activity.value.signal,
    activity.value.stepMs,
    intervals,
    {
      stepMs: activity.value.stepMs,
      maxOffsetMs: LYRICS_MAX_OFFSET_MS,
      minApplyOffsetMs: LYRICS_MIN_APPLY_OFFSET_MS,
      minAlignedScore: 0.25,
      minZScore: 3,
      minImprovement: 0.08,
      minCues,
      allowRateSearch: false,
      allowSplits: false,
      ...options,
    },
  );

  if (alignment.status !== "aligned") {
    return { sets, alignment };
  }

  return {
    sets: shiftSyncedSets(sets, alignment.offsetMs),
    alignment,
  };
});
