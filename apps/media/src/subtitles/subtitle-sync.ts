/**
 * Tiered, language-agnostic movie subtitle auto-sync over Lar's existing Effect + ffmpeg stack.
 *
 * - Tier 1 aligns a downloaded WebVTT track against an embedded text or bitmap subtitle track in
 *   the media file (milliseconds, language-agnostic).
 * - Tier 2 decodes mono 8 kHz speech-band (250–3400 Hz) PCM from the primary audio track via
 *   `MediaTools.startFfmpegPiped`, computes an adaptive RMS + ZCR speech-activity envelope on the
 *   fly, and runs the pure-TS FFT/affine/piecewise aligner (`signal-align.ts`).
 */
import type { SubtitleSyncResult } from "@lar-media/contracts/models/catalog";
import { Clock, Duration, Effect, Option } from "effect";

import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { parseAss } from "../segments/subtitles-cues.ts";
import { burnableText, readWithin } from "./burned-text.ts";
import {
  type ActivityEnvelopeOptions,
  type ActivityInterval,
  type AlignOptions,
  type AlignmentResult,
  alignIntervals,
  alignSignalToIntervals,
  applyAlignmentInterval,
  createPcmActivityAccumulator,
} from "./signal-align.ts";

/** A parsed WebVTT cue with dialogue vs. SDH classification. */
export interface ParsedVttCue {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly sdh: boolean;
}

/** Sync metadata paired with the final WebVTT text (retimed only when `status === "aligned"`). */
export interface WebVttSyncOutcome extends SubtitleSyncResult {
  readonly vtt: string;
}

/** Options for streaming bandpass PCM feature extraction via ffmpeg. */
export interface AudioActivityOptions {
  readonly path: string;
  readonly audioMap: string;
  readonly filterGraph: string;
  readonly sampleRate?: number;
  readonly stepMs?: number;
  readonly maxDurationSeconds: number;
  readonly timeout: Duration.Duration;
  readonly envelope?: ActivityEnvelopeOptions;
}

/** Options for tiered movie WebVTT auto-sync. */
export interface SyncWebVttOptions extends AlignOptions {
  readonly allowAudioFallback?: boolean;
}

const VAD_SAMPLE_RATE = 8000;

const VAD_STEP_MS = 20;

const MAX_AUDIO_DURATION_SECONDS = 4 * 3600;

const MAX_EMBEDDED_SUBTITLE_BYTES = 8 * 1024 * 1024;

const MAX_TIER1_CANDIDATES = 3;

const SUBTITLE_CONTAINERS = "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2,avi,mpegts,mpeg";

const TIMING_LINE =
  /^([ \t]*)((?:\d{1,3}:)?[0-5]\d:[0-5]\d[.,]\d{3})([ \t]+-->[ \t]+)((?:\d{1,3}:)?[0-5]\d:[0-5]\d[.,]\d{3})([ \t]+.*)?$/u;

const BLOCK_HEADER = /^(?:NOTE|STYLE|REGION)(?:[ \t]|$)/u;

const INLINE_TIMESTAMP_TAG = /<((?:\d{1,3}:)?[0-5]\d:[0-5]\d\.\d{3})>/gu;

/** Parses a WebVTT timestamp (`HH:MM:SS.mmm` or `MM:SS.mmm`) into milliseconds. */
const parseVttTimestamp = (raw: string): number | undefined => {
  const normalized = raw.trim().replace(",", ".");
  const match = /^(?:(\d{1,3}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/u.exec(normalized);

  if (match === null) return undefined;

  const hours = match[1] === undefined ? 0 : Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const millis = Number(match[4]);

  return hours * 3_600_000 + minutes * 60_000 + seconds * 1000 + millis;
};

/** Formats milliseconds as a WebVTT timestamp (`HH:MM:SS.mmm`), clamped at `00:00:00.000`. */
export const formatVttTimestamp = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const hours = Math.floor(clamped / 3_600_000);
  const minutes = Math.floor((clamped % 3_600_000) / 60_000);
  const seconds = Math.floor((clamped % 60_000) / 1000);
  const millis = clamped % 1000;

  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
};

const stripVttMarkup = (text: string): string =>
  text
    .replaceAll(/<[^>]{0,256}>/gu, "")
    .replaceAll(/\{[^}]{0,256}\}/gu, "")
    .trim();

const isSdhLine = (line: string): boolean => {
  const cleaned = stripVttMarkup(line).replace(/^-\s*/u, "").trim();

  if (cleaned === "") return true;

  if (/^[♪♫♬]/u.test(cleaned) || /[♪♫♬]$/u.test(cleaned)) return true;

  // Strip pure bracketed/parenthesized/asterisked non-speech descriptors (e.g. `[music]`, `(laughter)`).
  const withoutDescriptions = cleaned
    .replaceAll(/\[[^\]]{1,120}\]/gu, " ")
    .replaceAll(/\([^)]{1,120}\)/gu, " ")
    .replaceAll(/\*[^*]{1,80}\*/gu, " ")
    .trim();

  return !/[\p{L}\p{N}]/u.test(withoutDescriptions);
};

/**
 * Returns true when every line of a cue is non-dialogue SDH (music lyrics/notes, sound effects,
 * or punctuation without spoken words). SDH cues are excluded from speech-activity scoring while
 * remaining intact and retimed in the output WebVTT.
 */
export const isSdhCueText = (text: string): boolean => {
  const lines = text
    .split(/\r\n|\r|\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) return true;

  return lines.every(isSdhLine);
};

/** Parses every WebVTT cue while ignoring `NOTE`, `STYLE`, and `REGION` blocks. */
export const parseWebVttCues = (vtt: string): ReadonlyArray<ParsedVttCue> => {
  const lines = vtt.replace(/^\uFEFF/u, "").split(/\r\n|\n|\r/u);
  const cues: Array<ParsedVttCue> = [];
  let inNonCueBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    if (line.trim() === "") {
      inNonCueBlock = false;
      continue;
    }

    if (inNonCueBlock) continue;

    if (BLOCK_HEADER.test(line)) {
      inNonCueBlock = true;
      continue;
    }

    const timing = TIMING_LINE.exec(line);

    if (timing === null) continue;

    const startMs = parseVttTimestamp(timing[2] ?? "");
    const endMs = parseVttTimestamp(timing[4] ?? "");

    const payload: Array<string> = [];

    while (i + 1 < lines.length && (lines[i + 1] ?? "").trim() !== "") {
      i += 1;
      payload.push(lines[i] ?? "");
    }

    if (startMs === undefined || endMs === undefined || endMs <= startMs) continue;

    const text = payload.join("\n");

    cues.push({ startMs, endMs, text, sdh: isSdhCueText(text) });
  }

  return cues;
};

const shiftInlineTimestamps = (
  line: string,
  origStart: number,
  originForInline: number,
  rateScale: number,
  minMs: number,
  maxMs: number,
): string =>
  line.replaceAll(INLINE_TIMESTAMP_TAG, (full) => {
    const parsed = parseVttTimestamp(full.slice(1, -1));

    if (parsed === undefined) return full;

    const shifted = originForInline + Math.round((parsed - origStart) * rateScale);
    const clamped = Math.min(maxMs, Math.max(minMs, shifted));

    return `<${formatVttTimestamp(clamped)}>`;
  });

/**
 * Retimes every cue in a WebVTT file while preserving the header, `NOTE`/`STYLE`/`REGION` blocks,
 * cue identifiers, cue settings/positioning, line endings, inline cue timestamps, and SDH cues.
 * Each cue receives a single piecewise segment offset so cues straddling a split keep their scaled
 * duration and remain ordered across negative split jumps.
 */
export const retimeWebVtt = (
  vtt: string,
  alignment: Pick<AlignmentResult, "offsetMs" | "rateScale" | "splits">,
): string => {
  const eol = vtt.includes("\r\n")
    ? "\r\n"
    : vtt.includes("\n")
      ? "\n"
      : vtt.includes("\r")
        ? "\r"
        : "\n";

  const hasBom = vtt.startsWith("\uFEFF");
  const lines = (hasBom ? vtt.slice(1) : vtt).split(/\r\n|\n|\r/u);

  interface RetimedCue {
    readonly timingLineIndex: number;
    readonly payloadLineIndices: ReadonlyArray<number>;
    readonly prefix: string;
    readonly arrow: string;
    readonly settings: string;
    readonly origStart: number;
    readonly origEnd: number;
    readonly minDuration: number;
    readonly segmentOffsetMs: number;
    newStart: number;
    newEnd: number;
    originForInline: number;
  }

  const cues: Array<RetimedCue> = [];
  let inNonCueBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    if (line.trim() === "") {
      inNonCueBlock = false;
      continue;
    }

    if (inNonCueBlock) continue;

    if (BLOCK_HEADER.test(line)) {
      inNonCueBlock = true;
      continue;
    }

    const timing = TIMING_LINE.exec(line);

    if (timing === null) continue;

    const origStart = parseVttTimestamp(timing[2] ?? "");
    const origEnd = parseVttTimestamp(timing[4] ?? "");
    const payloadLineIndices: Array<number> = [];

    while (i + 1 < lines.length && (lines[i + 1] ?? "").trim() !== "") {
      i += 1;
      payloadLineIndices.push(i);
    }

    if (origStart === undefined || origEnd === undefined) continue;

    const mapped = applyAlignmentInterval(
      origStart,
      origEnd,
      alignment.rateScale,
      alignment.offsetMs,
      alignment.splits,
    );

    const newStart = Math.max(0, mapped.startMs);
    const minDuration = Math.min(250, Math.max(1, origEnd - origStart));
    const newEnd = Math.max(newStart + minDuration, mapped.endMs);

    cues.push({
      timingLineIndex: i - payloadLineIndices.length,
      payloadLineIndices,
      prefix: timing[1] ?? "",
      arrow: timing[3] ?? " --> ",
      settings: timing[5] ?? "",
      origStart,
      origEnd,
      minDuration,
      segmentOffsetMs: mapped.segmentOffsetMs,
      newStart,
      newEnd,
      originForInline: mapped.startMs,
    });
  }

  for (let i = cues.length - 2; i >= 0; i -= 1) {
    const current = cues[i];
    const next = cues[i + 1];

    if (current === undefined || next === undefined) continue;

    if (current.origStart <= next.origStart && current.newStart > next.newStart) {
      const duration = current.newEnd - current.newStart;

      current.newStart = next.newStart;
      current.newEnd = current.newStart + duration;
      current.originForInline = current.newStart;
    } else if (
      current.segmentOffsetMs > next.segmentOffsetMs &&
      current.origEnd <= next.origStart &&
      current.newStart < next.newStart &&
      current.newEnd > next.newStart
    ) {
      current.newEnd = Math.max(current.newStart + current.minDuration, next.newStart);
    }
  }

  const out = [...lines];

  for (const cue of cues) {
    out[cue.timingLineIndex] =
      `${cue.prefix}${formatVttTimestamp(cue.newStart)}${cue.arrow}${formatVttTimestamp(cue.newEnd)}${cue.settings}`;

    for (const payloadIdx of cue.payloadLineIndices) {
      const payloadLine = out[payloadIdx];

      if (payloadLine !== undefined && payloadLine.includes("<")) {
        out[payloadIdx] = shiftInlineTimestamps(
          payloadLine,
          cue.origStart,
          cue.originForInline,
          alignment.rateScale,
          cue.newStart,
          cue.newEnd,
        );
      }
    }
  }

  return `${hasBom ? "\uFEFF" : ""}${out.join(eol)}`;
};

/**
 * Streams mono s16le PCM from ffmpeg through `createPcmActivityAccumulator` so memory stays
 * bounded regardless of media duration. Returns `Option.none()` if decoding fails or times out.
 */
export const extractAudioActivity = Effect.fn("SubtitleSync.extractAudioActivity")(function* (
  options: AudioActivityOptions,
): Effect.fn.Return<
  Option.Option<{ readonly signal: Float64Array; readonly stepMs: number }>,
  never,
  MediaTools.Service
> {
  const tools = yield* MediaTools.Service;
  const sampleRate = options.sampleRate ?? VAD_SAMPLE_RATE;
  const stepMs = options.stepMs ?? VAD_STEP_MS;
  const maxFrames = Math.ceil((options.maxDurationSeconds * 1000) / stepMs) + 1;

  const run = Effect.gen(function* () {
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
        "-i",
        options.path,
        "-vn",
        "-sn",
        "-dn",
        "-map",
        options.audioMap,
        "-t",
        String(options.maxDurationSeconds),
        "-af",
        options.filterGraph,
        "-f",
        "s16le",
        "-acodec",
        "pcm_s16le",
        "pipe:3",
      ],
      undefined,
      { background: true },
    );

    const accumulator = createPcmActivityAccumulator(sampleRate, stepMs, maxFrames);

    yield* Effect.tryPromise({
      try: async () => {
        for await (const chunk of running.output) {
          accumulator.push(chunk);

          if (accumulator.frameCount() >= maxFrames) break;
        }
      },
      catch: (cause) =>
        new MediaTools.MediaToolFailed({
          tool: "ffmpeg",
          exitCode: null,
          signal: null,
          stderr: "Could not read audio activity PCM stream",
          stderrHead: "",
          cause,
        }),
    });

    yield* running.exit;

    const signal = accumulator.finish(options.envelope);

    return signal.length > 0 ? Option.some({ signal, stepMs }) : Option.none();
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeout,
      orElse: () => Effect.succeedNone,
    }),
    Effect.catchTag("MediaToolFailed", () => Effect.succeedNone),
  );

  return yield* run;
});

const embeddedTrackPreference = (track: CheckedMediaFile["probe"]["subtitles"][number]): number =>
  Number(track.kind === "text") * 8 +
  Number(!track.hearingImpaired) * 4 +
  Number(track.default) * 2 +
  Number(track.language === "eng" || track.language === "en");

const extractEmbeddedTextIntervals = Effect.fnUntraced(function* (
  file: CheckedMediaFile,
  index: number,
  durationMs: number,
  timeout: Duration.Duration,
): Effect.fn.Return<ReadonlyArray<ActivityInterval>, never, MediaTools.Service> {
  const tools = yield* MediaTools.Service;

  const run = Effect.gen(function* () {
    const running = yield* tools.startFfmpegPiped(
      [
        "-nostdin",
        "-v",
        "error",
        "-max_alloc",
        String(MAX_EMBEDDED_SUBTITLE_BYTES * 8),
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        SUBTITLE_CONTAINERS,
        "-i",
        file.path,
        "-map",
        `0:${String(index)}`,
        "-c:s",
        "ass",
        "-f",
        "ass",
        "pipe:3",
      ],
      undefined,
      { background: true },
    );

    const script = yield* Effect.tryPromise({
      try: () => readWithin(running.output, MAX_EMBEDDED_SUBTITLE_BYTES),
      catch: (cause) =>
        new MediaTools.MediaToolFailed({
          tool: "ffmpeg",
          exitCode: null,
          signal: null,
          stderr: "Unreadable embedded subtitle pipe",
          stderrHead: "",
          cause,
        }),
    });

    if (script === undefined) return [];

    yield* running.exit;

    return parseAss(script, durationMs, 0)
      .filter((cue) => cue.role === "dialogue" || cue.role === "recap" || cue.role === "preview")
      .map((cue): ActivityInterval => ({ startMs: cue.startMs, endMs: cue.endMs }));
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.succeed([]) }),
    Effect.catchTag("MediaToolFailed", () => Effect.succeed([])),
  );

  return yield* run;
});

const extractEmbeddedBitmapIntervals = Effect.fnUntraced(function* (
  file: CheckedMediaFile,
  index: number,
  durationMs: number,
  timeout: Duration.Duration,
): Effect.fn.Return<ReadonlyArray<ActivityInterval>, never, MediaTools.Service> {
  const tools = yield* MediaTools.Service;

  const listing = yield* tools
    .ffprobeUntil(
      [
        "-v",
        "error",
        "-max_alloc",
        String(MAX_EMBEDDED_SUBTITLE_BYTES * 8),
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        SUBTITLE_CONTAINERS,
        "-select_streams",
        String(index),
        "-show_entries",
        "packet=pts_time,duration_time",
        "-of",
        "csv=p=0",
        file.path,
      ],
      (text) => text.length >= MAX_EMBEDDED_SUBTITLE_BYTES,
      { timeout },
    )
    .pipe(Effect.catchTag("MediaToolFailed", () => Effect.succeed("")));

  if (listing === "" || listing.length >= MAX_EMBEDDED_SUBTITLE_BYTES) return [];

  const packets: Array<{ readonly startMs: number; readonly durationMs: number | undefined }> = [];

  for (const line of listing.split("\n", 25_001)) {
    const trimmed = line.trim();

    if (trimmed === "") continue;

    const [ptsRaw = "", durRaw = ""] = trimmed.split(",");
    const pts = Number(ptsRaw);

    if (!Number.isFinite(pts)) continue;

    const startMs = Math.round((pts - file.probe.startSeconds) * 1000);

    if (startMs < 0 || startMs >= durationMs) continue;

    const dur = Number(durRaw);

    const packetDurationMs =
      Number.isFinite(dur) && dur > 0.05 && dur <= 15 ? Math.round(dur * 1000) : undefined;

    packets.push({ startMs, durationMs: packetDurationMs });
  }

  const intervals: Array<ActivityInterval> = [];

  for (let i = 0; i < packets.length; i += 1) {
    const current = packets[i];

    if (current === undefined) continue;

    if (current.durationMs !== undefined) {
      intervals.push({
        startMs: current.startMs,
        endMs: Math.min(durationMs, current.startMs + current.durationMs),
      });
      continue;
    }

    const next = packets[i + 1];

    if (
      next !== undefined &&
      next.startMs > current.startMs &&
      next.startMs - current.startMs <= 8000
    ) {
      // PGS/VobSub display packets are typically paired with a following clear packet.
      intervals.push({ startMs: current.startMs, endMs: next.startMs });
      i += 1;
    } else {
      const endMs = Math.min(
        durationMs,
        next !== undefined
          ? Math.min(next.startMs, current.startMs + 1500)
          : current.startMs + 1500,
      );

      if (endMs > current.startMs) intervals.push({ startMs: current.startMs, endMs });
    }
  }

  return intervals;
});

const toOutcome = (
  result: AlignmentResult,
  method: SubtitleSyncResult["method"],
  rawVtt: string,
): WebVttSyncOutcome => ({
  status: result.status,
  method,
  offsetMs: result.offsetMs,
  rateScale: result.rateScale,
  splits: result.splits,
  confidence: result.confidence,
  baselineScore: result.baselineScore,
  alignedScore: result.alignedScore,
  vtt: result.status === "aligned" ? retimeWebVtt(rawVtt, result) : rawVtt,
});

const skippedOutcome = (
  rawVtt: string,
  method: SubtitleSyncResult["method"] = "none",
  baselineScore = 0,
  alignedScore = 0,
): WebVttSyncOutcome => ({
  status: "skipped-low-confidence",
  method,
  offsetMs: 0,
  rateScale: 1,
  splits: [],
  confidence: 0,
  baselineScore,
  alignedScore,
  vtt: rawVtt,
});

/**
 * Aligns a downloaded WebVTT subtitle against `file`. Tries embedded subtitle reference timing
 * first (Tier 1), then falls back to speech-band audio VAD alignment (Tier 2). Always returns a
 * valid outcome and never throws on low-confidence or undecodable inputs.
 */
export const syncWebVtt = Effect.fn("SubtitleSync.syncWebVtt")(function* (
  file: CheckedMediaFile,
  rawVtt: string,
  options: SyncWebVttOptions = {},
): Effect.fn.Return<WebVttSyncOutcome, never, MediaTools.Service | MediaConfig.Service> {
  const config = yield* MediaConfig.Service;
  const cues = parseWebVttCues(rawVtt);

  const dialogueIntervals: ReadonlyArray<ActivityInterval> = cues
    .filter((cue) => !cue.sdh)
    .map((cue) => ({ startMs: cue.startMs, endMs: cue.endMs }));

  const minCues = options.minCues ?? 4;

  if (dialogueIntervals.length < minCues) {
    return skippedOutcome(rawVtt);
  }

  const probeDurationMs =
    file.probe.durationSeconds > 0
      ? Math.round(file.probe.durationSeconds * 1000)
      : (dialogueIntervals.at(-1)?.endMs ?? 0) + 60_000;

  const tier1BudgetMs = Duration.toMillis(
    Duration.min(config.fileScanTimeout, Duration.seconds(45)),
  );

  const tier1DeadlineMs = (yield* Clock.currentTimeMillis) + tier1BudgetMs;

  const embeddedCandidates = file.probe.subtitles
    .filter((track) => !track.forced && (burnableText(track.codec) || track.kind === "bitmap"))
    .toSorted((a, b) => embeddedTrackPreference(b) - embeddedTrackPreference(a))
    .slice(0, MAX_TIER1_CANDIDATES);

  for (const candidate of embeddedCandidates) {
    const remainingMs = tier1DeadlineMs - (yield* Clock.currentTimeMillis);

    if (remainingMs <= 0) break;

    const candidateTimeout = Duration.millis(remainingMs);

    const refIntervals =
      candidate.kind === "bitmap"
        ? yield* extractEmbeddedBitmapIntervals(
            file,
            candidate.index,
            probeDurationMs,
            candidateTimeout,
          )
        : yield* extractEmbeddedTextIntervals(
            file,
            candidate.index,
            probeDurationMs,
            candidateTimeout,
          );

    if (refIntervals.length < minCues) continue;

    const tier1 = alignIntervals(refIntervals, dialogueIntervals, {
      stepMs: VAD_STEP_MS,
      minAlignedScore: 0.28,
      minZScore: 4,
      ...options,
    });

    if (tier1.status === "aligned" || tier1.status === "already-synced") {
      return toOutcome(tier1, "embedded-subtitle", rawVtt);
    }
  }

  if (options.allowAudioFallback === false) {
    return skippedOutcome(rawVtt);
  }

  const audioTrack = file.probe.audio.find((track) => track.default) ?? file.probe.audio[0];

  if (audioTrack === undefined) {
    return skippedOutcome(rawVtt);
  }

  const maxDurationSeconds =
    file.probe.durationSeconds > 0
      ? Math.min(MAX_AUDIO_DURATION_SECONDS, Math.ceil(file.probe.durationSeconds) + 5)
      : MAX_AUDIO_DURATION_SECONDS;

  const vadTimeout = Duration.min(
    Duration.max(config.fileScanTimeout, Duration.seconds(30)),
    Duration.seconds(90),
  );

  const activity = yield* extractAudioActivity({
    path: file.path,
    audioMap: `0:${String(audioTrack.index)}`,
    filterGraph: `aresample=${String(VAD_SAMPLE_RATE)}:ochl=mono:osf=s16:first_pts=0,highpass=f=250,lowpass=f=3400`,
    sampleRate: VAD_SAMPLE_RATE,
    stepMs: VAD_STEP_MS,
    maxDurationSeconds,
    timeout: vadTimeout,
  });

  if (Option.isNone(activity)) {
    return skippedOutcome(rawVtt, "audio-vad");
  }

  const tier2 = alignSignalToIntervals(
    activity.value.signal,
    activity.value.stepMs,
    dialogueIntervals,
    {
      stepMs: activity.value.stepMs,
      minAlignedScore: 0.22,
      minZScore: 3.8,
      minImprovement: 0.05,
      ...options,
    },
  );

  return toOutcome(tier2, "audio-vad", rawVtt);
});
