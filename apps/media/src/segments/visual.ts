import { type MediaSegment, visibleSegment } from "@lar-media/contracts/segments";
import {
  TRICKPLAY_COLUMNS,
  TRICKPLAY_ROWS,
  TrickplayManifest,
  trickplayVersion,
} from "@lar-media/contracts/trickplay";
import { Duration, Effect, FileSystem, Option, type PlatformError, Schema } from "effect";

import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { TONE_MAP } from "../trickplay/trickplay-generator.ts";
import * as TrickplayStore from "../trickplay/trickplay-store.ts";
import {
  candidateWindows,
  creditRuns,
  SAMPLE_HEIGHT,
  SAMPLE_WIDTH,
  sampleFrames,
  STEP_MS,
  type VisualHints,
} from "./visual-credits.ts";

const parseManifest = Schema.decodeEffect(Schema.fromJsonString(TrickplayManifest));

const PER_SHEET = TRICKPLAY_ROWS * TRICKPLAY_COLUMNS;

// One hour at five-second intervals or six minutes at two frames per second, under 26 MiB.
const MAX_SAMPLES = 720;

// Refinement decodes every intervening frame. Keep each source read well
// inside the three-minute process timeout even for slow software decoders.
const REFINE_BATCH_MS = 60_000;

interface SampleBatch {
  readonly input: readonly string[];
  readonly filter: string;
  readonly startMs: number;
  readonly intervalMs: number;
  readonly count: number;
  readonly hdr: boolean;
}

// Each batch writes at most MAX_SAMPLES grayscale frames. Keep binary video out of the media
// tool's text logs and release the temporary file on success, failure or interruption.
const decode = Effect.fn("Visual.decode")(function* (batch: SampleBatch) {
  const tools = yield* MediaTools.Service;
  const fs = yield* FileSystem.FileSystem;
  const output = yield* fs.makeTempFileScoped();

  const run = (toneMap: readonly string[]) =>
    tools.ffmpegInBackground(
      [
        "-nostdin",
        "-v",
        "error",
        "-y",
        "-threads",
        "1",
        "-filter_threads",
        "1",
        "-protocol_whitelist",
        "file",
        ...batch.input,
        "-an",
        "-sn",
        "-dn",
        "-threads",
        "1",
        "-vf",
        [
          batch.filter,
          `scale=${String(SAMPLE_WIDTH)}:${String(SAMPLE_HEIGHT)}:out_range=full`,
          ...toneMap,
          "format=gray",
        ].join(","),
        "-fps_mode",
        "passthrough",
        "-frames:v",
        String(batch.count),
        "-f",
        "rawvideo",
        output,
      ],
      { timeout: Duration.minutes(3) },
    );

  yield* batch.hdr
    ? run([TONE_MAP]).pipe(Effect.catchTag("MediaToolFailed", () => run([])))
    : run([]);

  const bytes = yield* fs.readFile(output);
  const frames = [];

  for (const frame of sampleFrames(bytes, batch.startMs, batch.intervalMs)) {
    frames.push(frame);

    if (frames.length % 16 === 0) yield* Effect.yieldNow;
  }

  return frames;
}, Effect.scoped);

const thumbnailSamples = Effect.fn("Visual.thumbnailSamples")(function* (
  file: CheckedMediaFile,
  tailMs: number,
  durationMs: number,
) {
  const store = yield* TrickplayStore.Service;
  const fs = yield* FileSystem.FileSystem;
  const version = trickplayVersion(file.sizeBytes, file.modifiedAtMs);
  const path = yield* store.find(file.fileId, version, "manifest.json");

  if (Option.isNone(path)) return undefined;

  const manifest = yield* parseManifest(yield* fs.readFileString(path.value));
  const { intervalMs, thumbnailCount } = manifest;
  const first = Math.ceil(tailMs / intervalMs);

  // A sparse, incomplete, or stale sheet cannot locate a transition within the refinement window.
  if (
    manifest.version !== version ||
    manifest.columns !== TRICKPLAY_COLUMNS ||
    manifest.rows !== TRICKPLAY_ROWS ||
    intervalMs > 10_000 ||
    thumbnailCount !== Math.ceil(durationMs / intervalMs) ||
    thumbnailCount - first > MAX_SAMPLES ||
    first >= thumbnailCount
  )
    return undefined;

  const frames = [];

  for (let index = first; index < thumbnailCount;) {
    const sheet = Math.floor(index / PER_SHEET);
    const offset = index % PER_SHEET;
    const count = Math.min(PER_SHEET - offset, thumbnailCount - index);
    const jpg = yield* store.find(file.fileId, version, `${String(sheet)}.jpg`);

    if (Option.isNone(jpg)) return undefined;

    const batch = yield* decode({
      input: ["-f", "image2", "-pattern_type", "none", "-i", jpg.value],
      filter: `untile=${String(TRICKPLAY_COLUMNS)}x${String(TRICKPLAY_ROWS)},trim=start_frame=${String(offset)}`,
      startMs: index * intervalMs,
      intervalMs,
      count,
      hdr: false,
    });

    if (batch.length !== count) return undefined;

    frames.push(...batch);
    index += count;
  }

  return frames;
});

/**
 * Find credit cards and rolls in the last quarter of a file. Cached thumbnails or sparse
 * keyframes only nominate windows. Full source frames decide where a skip may start and end.
 */
export const detectVisual = Effect.fn("Visual.detectVisual")(function* (
  file: CheckedMediaFile,
  durationMs: number,
  hints: VisualHints = {},
): Effect.fn.Return<
  readonly MediaSegment[],
  MediaTools.MediaToolFailed | PlatformError.PlatformError,
  MediaTools.Service | FileSystem.FileSystem | TrickplayStore.Service
> {
  const video = file.probe.video;

  if (video === undefined || !Number.isSafeInteger(durationMs) || durationMs < 8000) return [];

  const tailMs = Math.floor(durationMs * 0.75);

  const source = (startMs: number, endMs: number, intervalMs: number) =>
    decode({
      input: [
        "-ss",
        String(startMs / 1000),
        "-t",
        String((endMs - startMs) / 1000),
        ...(intervalMs === STEP_MS ? [] : ["-skip_frame", "nokey"]),
        "-i",
        file.path,
        "-map",
        `0:${String(video.index)}`,
      ],
      filter: `fps=fps=1000/${String(intervalMs)}:round=up:start_time=0:eof_action=pass`,
      startMs,
      intervalMs,
      count: Math.ceil((endMs - startMs) / intervalMs),
      hdr: video.dynamicRange !== "sdr",
    });

  const cached = yield* thumbnailSamples(file, tailMs, durationMs).pipe(
    Effect.orElseSucceed(() => undefined),
  );

  const coarse =
    cached ??
    (yield* source(
      tailMs,
      durationMs,
      Math.max(5000, Math.ceil((durationMs - tailMs) / MAX_SAMPLES)),
    ));

  const segments: MediaSegment[] = [];

  for (const window of candidateWindows(coarse, durationMs, hints)) {
    const frames = [];

    for (let start = window.startMs; start < window.endMs; start += REFINE_BATCH_MS) {
      const end = Math.min(window.endMs, start + REFINE_BATCH_MS);
      const batch = yield* source(start, end, STEP_MS);

      frames.push(...batch);

      if (batch.length < Math.ceil((end - start) / STEP_MS)) break;
    }

    segments.push(...creditRuns(frames, durationMs, hints));
  }

  // An isolated card well before the end can be text in the story or a
  // screen recording. A roll or another credit block supplies stronger evidence.
  const [first, second] = segments.filter(visibleSegment);

  if (
    first !== undefined &&
    second === undefined &&
    first.confidence < 0.85 &&
    durationMs - first.endMs > 60_000
  ) {
    return segments.map((segment) =>
      segment === first ? { ...segment, confidence: 0.5 } : segment,
    );
  }

  return segments;
});
