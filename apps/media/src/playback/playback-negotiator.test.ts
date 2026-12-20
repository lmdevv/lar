import { assert, describe, it } from "@effect/vitest";
import type { LogRecord } from "@lar-media/contracts/diagnostics";
import { MediaFileId } from "@lar-media/contracts/ids";
import {
  type ClientCapabilities,
  InsufficientTranscodeSpace,
  MediaFileNotFound,
  type NegotiateRequest,
  StreamId,
  TranscodeCapacityReached,
  type TranscodeSummary,
} from "@lar-media/contracts/media-playback";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FileSystem,
  Layer,
  Logger,
  Option,
  Path,
  Predicate,
  Redacted,
} from "effect";

import { decodeRecord } from "../logging/log-query.ts";
import type { AudioTrack, MediaProbe, VideoStream } from "../media/media-probe.ts";
import { redactedLine } from "../observability.ts";
import { verifiedFor } from "../testing/capability-snapshots.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { signTestToken, testTokensLayer } from "../testing/test-tokens.ts";
import * as EndedSessions from "./ended-sessions.ts";
import * as FileResolver from "./file-resolver.ts";
import * as KeyframeIndex from "./keyframe-index.ts";
import { modeOf, VideoPlan } from "./playback-decision.ts";
import * as PlaybackNegotiator from "./playback-negotiator.ts";
import * as PlaybackReporter from "./playback-reporter.ts";
import * as StreamSessions from "./stream-sessions.ts";
import * as TranscodeCapabilities from "./transcode-capabilities.ts";

const ROOT = "/media";

const h264: VideoStream = {
  index: 0,
  codec: "h264",
  profile: "High",
  level: 41,
  bitDepth: 8,
  width: 1920,
  height: 1080,
  dynamicRange: "sdr",
  frameRate: 24,
};

const mpeg2: VideoStream = {
  index: 0,
  codec: "mpeg2video",
  profile: "Main",
  level: 8,
  bitDepth: 8,
  width: 1920,
  height: 1080,
  dynamicRange: "sdr",
  frameRate: 24,
};

const aac: AudioTrack = { index: 1, codec: "aac", channels: 2, default: true };

const chrome: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264" }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

const makeFile = (
  id: string,
  probe: MediaProbe,
  sizeBytes = 693_750_000,
): FileResolver.ResolvedMediaFile => ({
  fileId: MediaFileId.make(id),
  path: `${ROOT}/${id}.${probe.container}`,
  sizeBytes,
  modifiedAtMs: 1_700_000_000_000,
  probe,
  subtitles: [],
});

const makeProbe = (
  container: MediaProbe["container"],
  video: VideoStream,
  options: {
    readonly bitRate?: number | undefined;
    readonly durationSeconds?: number;
    readonly subtitles?: MediaProbe["subtitles"];
  } = {},
): MediaProbe => ({
  container,
  formatName: container,
  durationSeconds: options.durationSeconds ?? 600,
  startSeconds: 0,
  bitRate: options.bitRate,
  video,
  audio: [aac],
  subtitles: options.subtitles ?? [],
  chapters: [],
});

const emptySummary: TranscodeSummary = {
  stages: [],
  changes: [],
};

interface HarnessOptions {
  readonly file: FileResolver.ResolvedMediaFile;
  readonly onEncodeStart?: () => Effect.Effect<never, StreamSessions.StartError>;
  readonly onCopyStart?: () => Effect.Effect<never, StreamSessions.StartError>;
  readonly hidesPictures?: boolean;
}

const streamIdFor = (index: number): StreamId =>
  StreamId.make(`stream_${String(index).padStart(15, "0")}`);

/** Wires the real `PlaybackNegotiator.layer` against faithful in-memory test services. */
const runHarness = <A, E>(
  options: HarnessOptions,
  program: (harness: {
    readonly negotiate: (
      request: Omit<NegotiateRequest, "token" | "capabilities"> & {
        readonly sid?: string;
        readonly capabilities?: ClientCapabilities;
      },
    ) => Effect.Effect<
      Effect.Success<ReturnType<PlaybackNegotiator.Interface["negotiate"]>>,
      Effect.Error<ReturnType<PlaybackNegotiator.Interface["negotiate"]>>
    >;
    readonly starts: ReadonlyArray<StreamSessions.StartRequest>;
    readonly directCalls: () => number;
    readonly keyframeCalls: () => number;
    readonly logs: ReadonlyArray<LogRecord>;
    readonly events: Effect.Effect<ReadonlyArray<PlaybackReporter.PlaybackEvent>>;
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const starts: Array<StreamSessions.StartRequest> = [];
    const logs: Array<LogRecord> = [];
    let directCount = 0;
    let keyframeCount = 0;

    const fs = FileSystem.makeNoop({
      realPath: (target) => Effect.succeed(target),
    });

    const fileResolver = Layer.succeed(
      FileResolver.Service,
      FileResolver.Service.of({
        resolve: (fileId) =>
          fileId === options.file.fileId
            ? Effect.succeed(options.file)
            : Effect.fail(new MediaFileNotFound({ fileId })),
      }),
    );

    const capabilities = Layer.succeed(
      TranscodeCapabilities.Service,
      TranscodeCapabilities.Service.of({
        current: () => Effect.succeed(verifiedFor(options.file.probe)),
        resolve: () => Effect.succeed(verifiedFor(options.file.probe)),
        diagnose: () => Effect.die("unused"),
        inventory: Effect.die("unused"),
        hardwareEncoder: Effect.undefined,
      }),
    );

    const keyframes = Layer.succeed(
      KeyframeIndex.Service,
      KeyframeIndex.Service.of({
        keyframes: () =>
          Effect.sync(() => {
            keyframeCount += 1;

            return { times: [0, 2, 4, 6], hidesPictures: options.hidesPictures ?? false };
          }),
        keyframesWithin: () =>
          Effect.sync(() => {
            keyframeCount += 1;

            return Option.some({
              times: [0, 2, 4, 6],
              hidesPictures: options.hidesPictures ?? false,
            });
          }),
      }),
    );

    const sessions = Layer.succeed(
      StreamSessions.Service,
      StreamSessions.Service.of({
        negotiate: () =>
          Effect.succeed({
            direct: Effect.sync(() => {
              directCount += 1;

              return true;
            }),
            start: (startRequest) =>
              Effect.gen(function* () {
                starts.push(startRequest);

                const isEncode = VideoPlan.$is("Encode")(startRequest.plan.video);

                if (isEncode && options.onEncodeStart !== undefined) {
                  return yield* options.onEncodeStart();
                }

                if (!isEncode && options.onCopyStart !== undefined) {
                  return yield* options.onCopyStart();
                }

                return {
                  streamId: streamIdFor(starts.length),
                  generation: 1,
                  mode: modeOf(startRequest.plan.video, startRequest.plan.audio),
                  video: startRequest.plan.video,
                  transcode: emptySummary,
                  segmentIndex: 0,
                };
              }),
          }),
        openStream: () => Effect.succeedNone,
        playlist: () => Effect.die("unused"),
        init: () => Effect.die("unused"),
        segment: () => Effect.die("unused"),
        seek: () => Effect.die("unused"),
        stop: () => Effect.die("unused"),
        activeCount: Effect.succeed(0),
        runsAwaitingExit: Effect.succeed(0),
      }),
    );

    const logging = Logger.layer(
      [
        Logger.map(redactedLine, (line) => {
          logs.push(...Option.toArray(decodeRecord(line)));
        }),
      ],
      { mergeWithExisting: true },
    );

    const baseLayer = Layer.mergeAll(
      testConfigLayer({ LIBRARY_ROOTS: ROOT }),
      testTokensLayer.pipe(Layer.provide(EndedSessions.layerNone)),
      PlaybackReporter.layerRecording,
      fileResolver,
      capabilities,
      keyframes,
      sessions,
      Layer.succeed(FileSystem.FileSystem, fs),
      Path.layer,
      logging,
    );

    const fullLayer = PlaybackNegotiator.layer.pipe(Layer.provideMerge(baseLayer));

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const services = yield* Layer.build(fullLayer);
        const negotiator = Context.get(services, PlaybackNegotiator.Service);
        const recording = Context.get(services, PlaybackReporter.Recording);

        return yield* program({
          negotiate: ({ sid = "sess_1", capabilities: client = chrome, ...rest }) =>
            negotiator.negotiate(
              {
                token: Redacted.make(signTestToken({ fid: options.file.fileId, sid })),
                capabilities: client,
                ...rest,
              },
              "http://media.test",
            ),
          starts,
          directCalls: () => directCount,
          keyframeCalls: () => keyframeCount,
          logs,
          events: recording.events,
        }).pipe(Effect.provideContext(services));
      }),
    );
  });

const capacityFull = () => Effect.fail(new TranscodeCapacityReached({ limit: 1 }));

const spaceFull = () =>
  Effect.fail(
    new InsufficientTranscodeSpace({
      freeBytes: 1024,
      requiredBytes: 1024 * 1024,
    }),
  );

const failedWithTag = (
  exit: Exit.Exit<
    Effect.Success<ReturnType<PlaybackNegotiator.Interface["negotiate"]>>,
    Effect.Error<ReturnType<PlaybackNegotiator.Interface["negotiate"]>>
  >,
  tag: string,
): boolean => {
  if (Exit.isSuccess(exit)) return false;

  return Option.match(Cause.findErrorOption(exit.cause), {
    onNone: () => false,
    onSome: (error) => Predicate.isTagged(tag)(error),
  });
};

describe("PlaybackNegotiator", () => {
  it.effect(
    "falls back once to Direct when a provisional Auto cap hits TranscodeCapacityReached",
    () =>
      runHarness(
        {
          file: makeFile("mp4_heavy", makeProbe("mp4", h264, { bitRate: 9_250_000 })),
          onEncodeStart: capacityFull,
        },
        ({ negotiate, starts, directCalls, logs, events }) =>
          Effect.gen(function* () {
            const response = yield* negotiate({
              connection: { stalled: false },
              quality: { maxBitrate: 4_000_000 },
            });

            assert.strictEqual(response.mode, "direct");
            assert.deepStrictEqual(response.connection, {
              limit: undefined,
              estimate: undefined,
            });
            assert.strictEqual(starts.length, 1);
            assert.strictEqual(directCalls(), 1);

            const reported = yield* events;
            const [firstEvent] = reported;

            assert.strictEqual(reported.length, 1);
            assert.isDefined(firstEvent);
            assert.isTrue(PlaybackReporter.PlaybackEvent.guards.ModeChosen(firstEvent));

            if (PlaybackReporter.PlaybackEvent.guards.ModeChosen(firstEvent)) {
              assert.strictEqual(firstEvent.mode, "direct");
            }

            const fallbackLog = logs.find(
              (entry) => entry.message === "PlaybackNegotiator.auto_cap_fallback",
            );

            assert.isDefined(fallbackLog);
            assert.strictEqual(fallbackLog.annotations["reason"], "TranscodeCapacityReached");
            assert.strictEqual(fallbackLog.annotations["mode"], "direct");
          }),
      ),
  );

  it.effect(
    "falls back once to Direct when a provisional Auto cap hits InsufficientTranscodeSpace",
    () =>
      runHarness(
        {
          file: makeFile("mp4_space", makeProbe("mp4", h264, { bitRate: 9_250_000 })),
          onEncodeStart: spaceFull,
        },
        ({ negotiate, starts, directCalls, logs }) =>
          Effect.gen(function* () {
            const response = yield* negotiate({
              connection: { stalled: false },
              quality: { maxBitrate: 4_000_000 },
            });

            assert.strictEqual(response.mode, "direct");
            assert.strictEqual(starts.length, 1);
            assert.strictEqual(directCalls(), 1);

            const fallbackLog = logs.find(
              (entry) => entry.message === "PlaybackNegotiator.auto_cap_fallback",
            );

            assert.isDefined(fallbackLog);
            assert.strictEqual(fallbackLog.annotations["reason"], "InsufficientTranscodeSpace");
            assert.strictEqual(fallbackLog.annotations["mode"], "direct");
          }),
      ),
  );

  it.effect(
    "falls back once to HLS Copy when a provisional Auto cap on an MKV hits TranscodeCapacityReached",
    () =>
      runHarness(
        {
          file: makeFile("mkv_heavy", makeProbe("mkv", h264, { bitRate: 9_250_000 })),
          onEncodeStart: capacityFull,
        },
        ({ negotiate, starts, keyframeCalls, logs }) =>
          Effect.gen(function* () {
            const response = yield* negotiate({
              connection: { stalled: false },
              quality: { maxBitrate: 4_000_000 },
            });

            assert.strictEqual(response.mode, "remux");
            assert.strictEqual(starts.length, 2);

            const [firstStart, secondStart] = starts;

            assert.isDefined(firstStart);
            assert.isDefined(secondStart);
            assert.isTrue(VideoPlan.$is("Encode")(firstStart.plan.video));
            assert.isTrue(VideoPlan.$is("Copy")(secondStart.plan.video));
            assert.isUndefined(secondStart.quality);
            assert.isDefined(secondStart.keyframes);
            assert.strictEqual(keyframeCalls(), 1);

            const fallbackLog = logs.find(
              (entry) => entry.message === "PlaybackNegotiator.auto_cap_fallback",
            );

            assert.isDefined(fallbackLog);
            assert.strictEqual(fallbackLog.annotations["reason"], "TranscodeCapacityReached");
            assert.strictEqual(fallbackLog.annotations["mode"], "remux");
          }),
      ),
  );

  it.effect(
    "keeps the original capacity error when the uncapped Copy hides pictures or also fails to start",
    () =>
      Effect.gen(function* () {
        yield* runHarness(
          {
            file: makeFile("mkv_trimmed", makeProbe("mkv", h264, { bitRate: 9_250_000 })),
            onEncodeStart: capacityFull,
            hidesPictures: true,
          },
          ({ negotiate, starts }) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(
                negotiate({
                  connection: { stalled: false },
                  quality: { maxBitrate: 4_000_000 },
                }),
              );

              assert.isTrue(failedWithTag(exit, "TranscodeCapacityReached"));
              assert.strictEqual(starts.length, 1);
            }),
        );

        yield* runHarness(
          {
            file: makeFile("mkv_both_full", makeProbe("mkv", h264, { bitRate: 9_250_000 })),
            onEncodeStart: spaceFull,
            onCopyStart: capacityFull,
          },
          ({ negotiate, starts }) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(
                negotiate({
                  connection: { stalled: false },
                  quality: { maxBitrate: 4_000_000 },
                }),
              );

              // Preserves the original InsufficientTranscodeSpace even though Copy failed with capacity.
              assert.isTrue(failedWithTag(exit, "InsufficientTranscodeSpace"));
              assert.strictEqual(starts.length, 2);
            }),
        );
      }),
  );

  it.effect(
    "still fails when uncapped playback also requires encoding (burned subtitles or unsupported codec)",
    () =>
      Effect.gen(function* () {
        const withPgs = makeFile(
          "mp4_pgs",
          makeProbe("mp4", h264, {
            bitRate: 9_250_000,
            subtitles: [
              {
                index: 4,
                codec: "hdmv_pgs_subtitle",
                kind: "bitmap",
                default: false,
                forced: false,
                hearingImpaired: false,
              },
            ],
          }),
        );

        yield* runHarness(
          { file: withPgs, onEncodeStart: capacityFull },
          ({ negotiate, starts, directCalls }) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(
                negotiate({
                  connection: { stalled: false },
                  quality: { maxBitrate: 4_000_000 },
                  burnInSubtitle: "e4",
                }),
              );

              assert.isTrue(failedWithTag(exit, "TranscodeCapacityReached"));
              assert.strictEqual(starts.length, 1);
              assert.strictEqual(directCalls(), 0);
            }),
        );

        yield* runHarness(
          {
            file: makeFile("ts_mpeg2", makeProbe("ts", mpeg2, { bitRate: 9_250_000 })),
            onEncodeStart: spaceFull,
          },
          ({ negotiate, starts, directCalls }) =>
            Effect.gen(function* () {
              const exit = yield* Effect.exit(
                negotiate({
                  connection: { stalled: false },
                  quality: { maxBitrate: 4_000_000 },
                }),
              );

              assert.isTrue(failedWithTag(exit, "InsufficientTranscodeSpace"));
              assert.strictEqual(starts.length, 1);
              assert.strictEqual(directCalls(), 0);
            }),
        );
      }),
  );

  it.effect("does not fall back for manual quality caps or Auto without a provisional cap", () =>
    Effect.gen(function* () {
      const heavyMp4 = makeFile("mp4_manual", makeProbe("mp4", h264, { bitRate: 9_250_000 }));

      // Manual cap (no `connection`)
      yield* runHarness(
        { file: heavyMp4, onEncodeStart: capacityFull },
        ({ negotiate, starts, directCalls }) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(negotiate({ quality: { maxBitrate: 4_000_000 } }));

            assert.isTrue(failedWithTag(exit, "TranscodeCapacityReached"));
            assert.strictEqual(starts.length, 1);
            assert.strictEqual(directCalls(), 0);
          }),
      );

      // Auto after a stall (no provisional `request.quality`, learned limit forces encode)
      yield* runHarness(
        { file: heavyMp4, onEncodeStart: capacityFull },
        ({ negotiate, starts, directCalls }) =>
          Effect.gen(function* () {
            const exit = yield* Effect.exit(negotiate({ connection: { stalled: true } }));

            assert.isTrue(failedWithTag(exit, "TranscodeCapacityReached"));
            assert.strictEqual(starts.length, 1);
            assert.strictEqual(directCalls(), 0);
          }),
      );
    }),
  );

  it.effect("uses file.sizeBytes over duration when probe.bitRate is missing", () =>
    Effect.gen(function* () {
      // 187.5 MB over 600 s = 2.5 Mb/s: stays Direct under a 4 Mb/s bitrate-only cap.
      yield* runHarness(
        {
          file: makeFile("mp4_light_unrated", makeProbe("mp4", h264), 187_500_000),
          onEncodeStart: capacityFull,
        },
        ({ negotiate, starts, directCalls }) =>
          Effect.gen(function* () {
            const response = yield* negotiate({
              connection: { stalled: false },
              quality: { maxBitrate: 4_000_000 },
            });

            assert.strictEqual(response.mode, "direct");
            assert.strictEqual(starts.length, 0);
            assert.strictEqual(directCalls(), 1);
          }),
      );

      // 693.75 MB over 600 s = 9.25 Mb/s: encodes down to 720p under a 4 Mb/s bitrate-only cap.
      yield* runHarness(
        {
          file: makeFile("mp4_heavy_unrated", makeProbe("mp4", h264), 693_750_000),
        },
        ({ negotiate, starts }) =>
          Effect.gen(function* () {
            const response = yield* negotiate({
              connection: { stalled: false },
              quality: { maxBitrate: 4_000_000 },
            });

            assert.strictEqual(response.mode, "transcode-software");
            assert.strictEqual(response.video.height, 720);
            assert.strictEqual(starts.length, 1);
          }),
      );
    }),
  );
});
