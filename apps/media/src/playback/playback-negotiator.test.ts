import { assert, describe, it } from "@effect/vitest";
import type { LogRecord } from "@lar-media/contracts/diagnostics";
import { MediaFileId } from "@lar-media/contracts/ids";
import {
  type ClientCapabilities,
  InsufficientTranscodeSpace,
  KeyframeIndexFailed,
  MediaFileNotFound,
  type NegotiateRequest,
  StreamId,
  TranscodeCapacityReached,
} from "@lar-media/contracts/media-playback";
import { Context, Effect, FileSystem, Layer, Logger, Option, Path, Redacted, Result } from "effect";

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

const videoStream = (
  codec: string,
  overrides: { readonly profile?: string; readonly level?: number } = {},
): VideoStream => ({
  index: 0,
  codec,
  profile: overrides.profile ?? "High",
  level: overrides.level ?? 41,
  bitDepth: 8,
  width: 1920,
  height: 1080,
  dynamicRange: "sdr",
  frameRate: 24,
});

const h264 = videoStream("h264");

const mpeg2 = videoStream("mpeg2video", { profile: "Main", level: 8 });

const aac: AudioTrack = { index: 1, codec: "aac", channels: 2, default: true };

const pgsSubtitle: MediaProbe["subtitles"][number] = {
  index: 4,
  codec: "hdmv_pgs_subtitle",
  kind: "bitmap",
  default: false,
  forced: false,
  hearingImpaired: false,
};

const chrome: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264" }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

const autoCap = {
  connection: { stalled: false },
  quality: { maxBitrate: 4_000_000 },
} as const;

const capacityFull = new TranscodeCapacityReached({ limit: 1 });

const spaceFull = new InsufficientTranscodeSpace({
  freeBytes: 1024,
  requiredBytes: 1024 * 1024,
});

const mediaFile = (
  container: MediaProbe["container"],
  options: {
    readonly video?: VideoStream;
    readonly bitRate?: number | undefined;
    readonly sizeBytes?: number;
    readonly subtitles?: MediaProbe["subtitles"];
  } = {},
): FileResolver.ResolvedMediaFile => ({
  fileId: MediaFileId.make(`${container}_file`),
  path: `${ROOT}/${container}_file.${container}`,
  sizeBytes: options.sizeBytes ?? 693_750_000,
  modifiedAtMs: 1_700_000_000_000,
  probe: {
    container,
    formatName: container,
    durationSeconds: 600,
    startSeconds: 0,
    bitRate: "bitRate" in options ? options.bitRate : 9_250_000,
    video: options.video ?? h264,
    audio: [aac],
    subtitles: options.subtitles ?? [],
    chapters: [],
  },
  subtitles: [],
});

const heavyMp4 = mediaFile("mp4");

const heavyMkv = mediaFile("mkv");

type NegotiateInput = Omit<NegotiateRequest, "token" | "capabilities">;

interface HarnessOptions {
  readonly file: FileResolver.ResolvedMediaFile;
  readonly encodeError?: StreamSessions.StartError;
  readonly copyError?: StreamSessions.StartError;
  readonly hidesPictures?: boolean;
  readonly indexError?: KeyframeIndexFailed;
}

const unused = () => Effect.die("unused");

const staticLayers = Layer.mergeAll(
  testConfigLayer({ LIBRARY_ROOTS: ROOT }),
  testTokensLayer.pipe(Layer.provide(EndedSessions.layerNone)),
  Path.layer,
  Layer.succeed(
    FileSystem.FileSystem,
    FileSystem.makeNoop({ realPath: (target) => Effect.succeed(target) }),
  ),
);

const runNegotiation = Effect.fnUntraced(function* (
  options: HarnessOptions,
  request: NegotiateInput = autoCap,
) {
  const starts: Array<StreamSessions.StartRequest> = [];
  const logs: Array<LogRecord> = [];
  let directCalls = 0;
  let keyframeCalls = 0;

  const readKeyframes = Effect.gen(function* () {
    keyframeCalls += 1;

    if (options.indexError) return yield* options.indexError;

    return { times: [0, 2, 4, 6], hidesPictures: options.hidesPictures ?? false };
  });

  const capabilitiesSnapshot = () => Effect.succeed(verifiedFor(options.file.probe));

  const layers = PlaybackNegotiator.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        staticLayers,
        PlaybackReporter.layerRecording,
        Layer.succeed(FileResolver.Service, {
          resolve: (fileId) =>
            fileId === options.file.fileId
              ? Effect.succeed(options.file)
              : Effect.fail(new MediaFileNotFound({ fileId })),
        }),
        Layer.succeed(TranscodeCapabilities.Service, {
          current: capabilitiesSnapshot,
          resolve: capabilitiesSnapshot,
          diagnose: unused,
          inventory: Effect.die("unused"),
          hardwareEncoder: Effect.undefined,
        }),
        Layer.succeed(KeyframeIndex.Service, {
          keyframes: () => readKeyframes,
          keyframesWithin: () => Effect.asSome(readKeyframes),
        }),
        Layer.succeed(StreamSessions.Service, {
          negotiate: () =>
            Effect.succeed({
              direct: Effect.sync(() => {
                directCalls += 1;

                return true;
              }),
              start: (startRequest) =>
                Effect.gen(function* () {
                  starts.push(startRequest);

                  const failure = VideoPlan.$is("Encode")(startRequest.plan.video)
                    ? options.encodeError
                    : options.copyError;

                  if (failure !== undefined) return yield* failure;

                  return {
                    streamId: StreamId.make(`stream_${String(starts.length).padStart(15, "0")}`),
                    generation: 1,
                    mode: modeOf(startRequest.plan.video, startRequest.plan.audio),
                    video: startRequest.plan.video,
                    transcode: { stages: [], changes: [] },
                    segmentIndex: 0,
                  };
                }),
            }),
          openStream: () => Effect.succeedNone,
          playlist: unused,
          init: unused,
          segment: unused,
          seek: unused,
          stop: unused,
          activeCount: Effect.succeed(0),
          runsAwaitingExit: Effect.succeed(0),
        }),
        Logger.layer(
          [
            Logger.map(redactedLine, (line) => {
              logs.push(...Option.toArray(decodeRecord(line)));
            }),
          ],
          { mergeWithExisting: true },
        ),
      ),
    ),
  );

  const services = yield* Layer.build(layers);
  const negotiator = Context.get(services, PlaybackNegotiator.Service);
  const recording = Context.get(services, PlaybackReporter.Recording);

  const result = yield* Effect.result(
    negotiator.negotiate(
      {
        token: Redacted.make(signTestToken({ fid: options.file.fileId, sid: "sess_1" })),
        capabilities: chrome,
        ...request,
      },
      "http://media.test",
    ),
  ).pipe(Effect.provideContext(services));

  return {
    result,
    starts,
    directCalls,
    keyframeCalls,
    logs,
    events: yield* recording.events,
  };
}, Effect.scoped);

const negotiateOk = Effect.fnUntraced(function* (options: HarnessOptions) {
  const run = yield* runNegotiation(options);

  if (Result.isFailure(run.result)) return yield* run.result.failure;

  return { ...run, response: run.result.success };
});

const fallbackLogOf = (logs: ReadonlyArray<LogRecord>) =>
  logs.find((entry) => entry.message === "PlaybackNegotiator.auto_cap_fallback");

const assertFallbackLog = (logs: ReadonlyArray<LogRecord>, reason: string, mode: string): void => {
  const fallbackLog = fallbackLogOf(logs);

  assert.isDefined(fallbackLog);
  assert.strictEqual(fallbackLog.annotations["reason"], reason);
  assert.strictEqual(fallbackLog.annotations["mode"], mode);
};

interface NoFallbackCase extends HarnessOptions {
  readonly name: string;
  readonly request?: NegotiateInput;
  readonly encodeError: StreamSessions.StartError;
  readonly expectedStarts?: number;
}

const noFallbackCases: ReadonlyArray<NoFallbackCase> = [
  {
    name: "the fallback cannot read keyframes",
    file: heavyMkv,
    encodeError: spaceFull,
    indexError: new KeyframeIndexFailed({ fileId: heavyMkv.fileId, cause: "unreadable" }),
  },
  {
    name: "uncapped Copy hides pictures",
    file: heavyMkv,
    encodeError: capacityFull,
    hidesPictures: true,
  },
  {
    name: "uncapped Copy also fails to start and preserves the original error",
    file: heavyMkv,
    encodeError: spaceFull,
    copyError: capacityFull,
    expectedStarts: 2,
  },
  {
    name: "burned bitmap subtitles still require encoding",
    file: mediaFile("mp4", { subtitles: [pgsSubtitle] }),
    encodeError: capacityFull,
    request: { ...autoCap, burnInSubtitle: "e4" },
  },
  {
    name: "unsupported codec still requires encoding",
    file: mediaFile("ts", { video: mpeg2 }),
    encodeError: spaceFull,
  },
  {
    name: "a manual quality cap has no connection report",
    file: heavyMp4,
    encodeError: capacityFull,
    request: { quality: { maxBitrate: 4_000_000 } },
  },
  {
    name: "Auto after a stall has no provisional cap",
    file: heavyMp4,
    encodeError: capacityFull,
    request: { connection: { stalled: true } },
  },
];

describe("PlaybackNegotiator", () => {
  it.effect.each([
    { reason: "TranscodeCapacityReached", encodeError: capacityFull },
    { reason: "InsufficientTranscodeSpace", encodeError: spaceFull },
  ] as const)(
    "falls back once to Direct when a provisional Auto cap hits $reason",
    ({ reason, encodeError }) =>
      Effect.gen(function* () {
        const { response, starts, directCalls, logs, events } = yield* negotiateOk({
          file: heavyMp4,
          encodeError,
        });

        assert.strictEqual(response.mode, "direct");
        assert.deepStrictEqual(response.connection, { limit: undefined, estimate: undefined });
        assert.strictEqual(starts.length, 1);
        assert.strictEqual(directCalls, 1);

        const [firstEvent] = events;

        assert.strictEqual(events.length, 1);
        assert.isDefined(firstEvent);
        assert.isTrue(PlaybackReporter.PlaybackEvent.guards.ModeChosen(firstEvent));

        if (PlaybackReporter.PlaybackEvent.guards.ModeChosen(firstEvent)) {
          assert.strictEqual(firstEvent.mode, "direct");
        }

        assertFallbackLog(logs, reason, "direct");
      }),
  );

  it.effect(
    "falls back once to HLS Copy when a provisional Auto cap on an MKV hits TranscodeCapacityReached",
    () =>
      Effect.gen(function* () {
        const { response, starts, keyframeCalls, logs } = yield* negotiateOk({
          file: heavyMkv,
          encodeError: capacityFull,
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
        assert.strictEqual(keyframeCalls, 1);

        assertFallbackLog(logs, "TranscodeCapacityReached", "remux");
      }),
  );

  it.effect.each(noFallbackCases)(
    "keeps the original failure without falling back when $name",
    ({ request = autoCap, expectedStarts = 1, ...options }) =>
      Effect.gen(function* () {
        const { result, starts, directCalls, logs } = yield* runNegotiation(options, request);

        assert.deepStrictEqual(result, Result.fail(options.encodeError));
        assert.strictEqual(starts.length, expectedStarts);
        assert.strictEqual(directCalls, 0);
        assert.isUndefined(fallbackLogOf(logs));
      }),
  );

  it.effect("uses file.sizeBytes over duration when probe.bitRate is missing", () =>
    Effect.gen(function* () {
      const light = yield* negotiateOk({
        file: mediaFile("mp4", { bitRate: undefined, sizeBytes: 187_500_000 }),
        encodeError: capacityFull,
      });

      assert.strictEqual(light.response.mode, "direct");
      assert.strictEqual(light.starts.length, 0);
      assert.strictEqual(light.directCalls, 1);

      const heavy = yield* negotiateOk({
        file: mediaFile("mp4", { bitRate: undefined, sizeBytes: 693_750_000 }),
      });

      assert.strictEqual(heavy.response.mode, "transcode-software");
      assert.strictEqual(heavy.response.video.height, 720);
      assert.strictEqual(heavy.starts.length, 1);
    }),
  );
});
