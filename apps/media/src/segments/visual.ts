import { type MediaSegment, visibleSegment } from "@lar-media/contracts/segments";
import {
  TRICKPLAY_COLUMNS,
  TRICKPLAY_ROWS,
  TrickplayManifest,
  trickplayVersion,
} from "@lar-media/contracts/trickplay";
import { Duration, Effect, FileSystem, Option, type PlatformError, Schema } from "effect";

import {
  type BackgroundDecodePlan,
  cpuDecodePlan,
  planBackgroundDecode,
} from "../media/background-video.ts";
import * as MediaTools from "../media/media-tools.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { TONE_MAP } from "../trickplay/trickplay-generator.ts";
import * as TrickplayStore from "../trickplay/trickplay-store.ts";
import {
  candidateWindows,
  createFrameSampler,
  creditRuns,
  SAMPLE_FRAME_BYTES,
  SAMPLE_HEIGHT,
  SAMPLE_WIDTH,
  STEP_MS,
  type VisualHints,
} from "./visual-credits.ts";

const parseManifest = Schema.decodeEffect(Schema.fromJsonString(TrickplayManifest));

const PER_SHEET = TRICKPLAY_ROWS * TRICKPLAY_COLUMNS;

// One hour at five-second intervals for coarse scans; twelve minutes at two frames per second
// for full-window refinement streamed incrementally over pipe:3.
const MAX_COARSE_SAMPLES = 720;

const MAX_REFINE_SAMPLES = 1440;

interface SampleBatch {
  readonly input: readonly string[];
  readonly filter: string;
  readonly startMs: number;
  readonly intervalMs: number;
  readonly count: number;
  readonly hdr: boolean;
  readonly decodePlan?: BackgroundDecodePlan | undefined;
  readonly timeout?: Duration.Duration | undefined;
}

const failedPipe = (stderr: string, cause: unknown = null) =>
  new MediaTools.MediaToolFailed({
    tool: "ffmpeg",
    exitCode: null,
    signal: null,
    stderr,
    stderrHead: "",
    cause,
  });

const streamFrames = Effect.fn("Visual.streamFrames")(function* (
  args: ReadonlyArray<string>,
  startMs: number,
  intervalMs: number,
  maxFrames: number,
  timeout: Duration.Duration,
) {
  const tools = yield* MediaTools.Service;

  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tool = yield* tools.startFfmpegPiped(args, undefined, { background: true });
      const push = createFrameSampler(startMs, intervalMs);
      const frames: Array<ReturnType<typeof push>> = [];
      let carry = new Uint8Array(0);

      yield* Effect.tryPromise({
        try: async () => {
          for await (const chunk of tool.output) {
            if (frames.length >= maxFrames) continue;

            const combined =
              carry.length === 0
                ? chunk
                : Buffer.concat([carry, chunk], carry.length + chunk.length);

            let offset = 0;

            while (offset + SAMPLE_FRAME_BYTES <= combined.length && frames.length < maxFrames) {
              frames.push(push(combined.subarray(offset, offset + SAMPLE_FRAME_BYTES)));
              offset += SAMPLE_FRAME_BYTES;
            }

            carry =
              offset < combined.length
                ? Uint8Array.from(combined.subarray(offset))
                : new Uint8Array(0);
          }
        },
        catch: (cause) => failedPipe("Could not read visual frame stream", cause),
      });

      yield* tool.exit;

      return frames;
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(failedPipe("Visual frame stream timed out")),
    }),
  );
});

const buildDecodeArgs = (
  batch: SampleBatch,
  plan: BackgroundDecodePlan,
  toneMap: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const filters =
    plan.domain === "cpu"
      ? [
          batch.filter,
          `scale=${String(SAMPLE_WIDTH)}:${String(SAMPLE_HEIGHT)}:out_range=full`,
          ...toneMap,
          "format=gray",
        ]
      : [
          batch.filter,
          ...plan.preScaleFilters,
          ...plan.scaleAndDownload(SAMPLE_WIDTH, SAMPLE_HEIGHT),
          ...toneMap,
          "scale=out_range=full",
          "format=gray",
        ];

  return [
    "-nostdin",
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    ...plan.inputPrefix,
    ...batch.input,
    "-an",
    "-sn",
    "-dn",
    "-vf",
    filters.join(","),
    "-fps_mode",
    "passthrough",
    "-frames:v",
    String(batch.count),
    "-f",
    "rawvideo",
    "pipe:3",
  ];
};

// Stream grayscale frames over pipe:3 without writing temporary files. When a GPU path is
// selected, fall back cleanly to CPU on any decoder or driver failure.
const decode = Effect.fn("Visual.decode")(function* (batch: SampleBatch) {
  const plan = batch.decodePlan ?? cpuDecodePlan();
  const timeout = batch.timeout ?? Duration.minutes(3);

  const runWith = (active: BackgroundDecodePlan) => {
    const run = (toneMap: ReadonlyArray<string>) =>
      streamFrames(
        buildDecodeArgs(batch, active, toneMap),
        batch.startMs,
        batch.intervalMs,
        batch.count,
        timeout,
      );

    return batch.hdr
      ? run([TONE_MAP]).pipe(Effect.catchTag("MediaToolFailed", () => run([])))
      : run([]);
  };

  return plan.domain === "cpu"
    ? yield* runWith(plan)
    : yield* runWith(plan).pipe(Effect.catchTag("MediaToolFailed", () => runWith(cpuDecodePlan())));
});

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
  const expected = Math.ceil(durationMs / intervalMs);

  // A sparse, incomplete, or stale sheet cannot locate a transition within the refinement window.
  // Accept a sheet that ends at most one trailing slot short of the container duration when video
  // ends before audio or no keyframe lands in the final partial interval.
  if (
    manifest.version !== version ||
    manifest.columns !== TRICKPLAY_COLUMNS ||
    manifest.rows !== TRICKPLAY_ROWS ||
    intervalMs > 10_000 ||
    thumbnailCount > expected ||
    thumbnailCount < Math.max(1, expected - 1) ||
    thumbnailCount - first > MAX_COARSE_SAMPLES ||
    first >= thumbnailCount
  )
    return undefined;

  const cpu = cpuDecodePlan();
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
      decodePlan: cpu,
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

  const defaultTailMs = Math.floor(durationMs * 0.75);

  const tailMs =
    hints.creditChapterStartMs !== undefined
      ? Math.max(defaultTailMs, hints.creditChapterStartMs - 20_000)
      : defaultTailMs;

  const hdr = video.dynamicRange !== "sdr";

  const source = (
    startMs: number,
    endMs: number,
    intervalMs: number,
    options: {
      readonly decodePlan?: BackgroundDecodePlan;
      readonly skipFrame?: "nokey" | "noref";
      readonly timeout?: Duration.Duration;
    } = {},
  ) =>
    decode({
      input: [
        "-ss",
        String(startMs / 1000),
        "-t",
        String((endMs - startMs) / 1000),
        ...(options.skipFrame === undefined ? [] : ["-skip_frame", options.skipFrame]),
        "-i",
        file.path,
        "-map",
        `0:${String(video.index)}`,
      ],
      filter: `fps=fps=1000/${String(intervalMs)}:round=up:start_time=0:eof_action=pass`,
      startMs,
      intervalMs,
      count: Math.min(
        intervalMs === STEP_MS ? MAX_REFINE_SAMPLES : MAX_COARSE_SAMPLES,
        Math.ceil((endMs - startMs) / intervalMs),
      ),
      hdr,
      decodePlan: options.decodePlan,
      timeout: options.timeout,
    });

  const cached = yield* thumbnailSamples(file, tailMs, durationMs).pipe(
    Effect.orElseSucceed(() => undefined),
  );

  const coarse =
    cached ??
    (yield* source(
      tailMs,
      durationMs,
      Math.max(5000, Math.ceil((durationMs - tailMs) / MAX_COARSE_SAMPLES)),
      { skipFrame: "nokey" },
    ));

  const windows = candidateWindows(coarse, durationMs, hints);

  if (windows.length === 0) return [];

  const segments: MediaSegment[] = [];

  for (const window of windows) {
    const spanMs = window.endMs - window.startMs;
    const expected = Math.min(MAX_REFINE_SAMPLES, Math.ceil(spanMs / STEP_MS));
    const plan = yield* planBackgroundDecode(video, { hdr, skipLightH264: spanMs <= 60_000 });
    const timeout = Duration.minutes(Math.max(3, Math.ceil(spanMs / 60_000) * 2));

    // Skipping non-reference B-frames cuts decode cost on both hardware and CPU decoders without
    // dropping the I and P frames that supply 2 fps samples. Fall back to full decode if a sparse
    // stream comes short.
    const frames = yield* source(window.startMs, window.endMs, STEP_MS, {
      decodePlan: plan,
      skipFrame: "noref",
      timeout,
    }).pipe(
      Effect.filterOrElse(
        (sampled) => !(expected >= 4 && sampled.length < Math.floor(expected * 0.7)),
        () => source(window.startMs, window.endMs, STEP_MS, { decodePlan: plan, timeout }),
      ),
    );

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
