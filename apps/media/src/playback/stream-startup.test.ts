import { assert, describe, layer } from "@effect/vitest";
import { Deferred, Duration, Effect, FileSystem, Layer, Path, PlatformError, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { type ClientCapabilities, NegotiateResponse } from "@lar-media/contracts/media-playback";

import { LibraryId } from "@lar-media/contracts/ids";

import * as LibraryScanner from "../library/library-scanner.ts";
import * as MemoryLibrary from "../library/memory-library.ts";
import * as MediaTools from "../media/media-tools.ts";
import { writeFakeFfmpeg } from "../testing/fake-ffmpeg.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import * as FixtureWorkspace from "../testing/fixture-workspace.ts";
import * as MediaTestServer from "../testing/media-test-server.ts";
import { signTestToken } from "../testing/test-tokens.ts";
import { fragmentSpan, videoTiming } from "./fmp4-fragments.ts";
import { AudioPlan, VideoPlan } from "./playback-decision.ts";
import * as PlaybackReporter from "./playback-reporter.ts";
import * as StreamSessions from "./stream-sessions.ts";
import { hlsCommand } from "./transcode-command.ts";

const hasFfmpeg = await ffmpegAvailable();

const qsvFailsAfterFirstFragment = await writeFakeFfmpeg({
  qsvFailsAfterFirstFragmentBefore: 1_000_000,
});

/** The first picture arrives a segment late, as it can when a seek lands in a gap. */
const lateQuickSyncPicture = (real: MediaTools.Interface): MediaTools.Interface => ({
  ...real,
  startFfmpeg: (args) =>
    real.startFfmpeg(
      args.includes("hls") && args.includes("h264_qsv")
        ? [...args.slice(0, -1), "-output_ts_offset", "4", ...args.slice(-1)]
        : args,
    ),
});

const failsAfterFirstFragment = await writeFakeFfmpeg({ hlsFailsAfterFirstFragment: true });

const hlsRunEnded = Deferred.makeUnsafe<void>();

/** Completes `hlsRunEnded` once the server sees an HLS run end, however it ends. */
const notingHlsEnd = (real: MediaTools.Interface): MediaTools.Interface => ({
  ...real,
  startFfmpeg: (args) =>
    real.startFfmpeg(args).pipe(
      Effect.map((tool) =>
        args.includes("hls")
          ? {
              ...tool,
              exit: tool.exit.pipe(Effect.ensuring(Deferred.succeed(hlsRunEnded, undefined))),
            }
          : tool,
      ),
    ),
});

const stallsAfterTwoFragments = await writeFakeFfmpeg({ hlsStallsAfterFragments: 2 });

const unreadable = { firstFragmentOpens: 0 };

const flakyFirstFragment = (real: FileSystem.FileSystem): FileSystem.FileSystem =>
  FileSystem.FileSystem.of({
    ...real,
    open: (path, options) =>
      path.endsWith("/1/f0.m4s") && unreadable.firstFragmentOpens > 0
        ? Effect.suspend(() => {
            unreadable.firstFragmentOpens -= 1;

            return Effect.fail(
              PlatformError.systemError({
                _tag: "Busy",
                module: "FileSystem",
                method: "open",
                description: "the disk is busy",
              }),
            );
          })
        : real.open(path, options),
  });

const HALF_SECOND_GOPS = "Half Second Gops (2020)/Half Second Gops (2020).mkv";

const startsLateThenStalls = await writeFakeFfmpeg({
  hlsDelayMs: 1500,
  hlsStallsAfterFragments: 1,
});

const LATE_KEYFRAME = 383 / 24;

const directScreen: ClientCapabilities = {
  containers: ["mp4"],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: false,
  mse: true,
};

const wideBrowser: ClientCapabilities = {
  containers: [],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 3840,
  maxHeight: 2160,
  hls: false,
  mse: true,
};

const smallScreen: ClientCapabilities = {
  containers: [],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 120,
  hls: false,
  mse: true,
};

const remuxScreen: ClientCapabilities = {
  containers: [],
  videoCodecs: [{ codec: "h264", maxBitDepth: 8 }],
  audioCodecs: [{ codec: "aac" }],
  maxWidth: 1920,
  maxHeight: 1080,
  hls: false,
  mse: true,
};

const decodeNegotiation = Schema.decodeUnknownEffect(Schema.toCodecJson(NegotiateResponse));

describe.skipIf(!hasFfmpeg)("stream startup", () => {
  for (const picture of ["on time", "after the next segment boundary"] as const) {
    const probeTimeout = Duration.seconds(30);

    layer(
      MediaTestServer.layer(
        { FFMPEG_PATH: qsvFailsAfterFirstFragment, HARDWARE_ACCELERATION: "qsv" },
        picture === "on time"
          ? { probeTimeout }
          : { probeTimeout, mediaTools: lateQuickSyncPicture },
      ),
      { excludeTestServices: true, timeout: "60 seconds" },
    )((it) => {
      it.effect(
        `falls back to software when Quick Sync fails after its first fragment with picture ${picture}`,
        () =>
          Effect.gen(function* () {
            const server = yield* MediaTestServer.Service;
            const { library } = yield* FixtureWorkspace.Service;
            const recording = yield* PlaybackReporter.Recording;
            const token = signTestToken({ fid: server.fileId("movies", library.directMovie) });

            const negotiated = yield* HttpClient.execute(
              HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
                HttpClientRequest.bodyJsonUnsafe({ token, capabilities: smallScreen }),
              ),
            ).pipe(
              Effect.flatMap((response) => response.json),
              Effect.flatMap(decodeNegotiation),
              Effect.orDie,
            );

            assert.strictEqual(negotiated.mode, "transcode-software");
            assert.strictEqual(negotiated.generation, 2);

            const changes = (yield* recording.events).filter(
              PlaybackReporter.PlaybackEvent.guards.ModeChanged,
            );

            assert.deepStrictEqual(
              changes.map((change) => [change.from, change.to, change.reason]),
              [["transcode-qsv", "transcode-software", "hardware-unavailable"]],
            );

            const chosen = (yield* recording.events).find(
              PlaybackReporter.PlaybackEvent.guards.ModeChosen,
            );

            assert.strictEqual(chosen?.mode, "transcode-software");
            assert.deepStrictEqual(chosen?.outputVideo, negotiated.video);
            assert.isDefined(chosen?.sourceVideo);
          }),
        60_000,
      );
    });
  }

  layer(
    MediaTestServer.layer(
      { FFMPEG_PATH: qsvFailsAfterFirstFragment, HARDWARE_ACCELERATION: "qsv" },
      {
        probeTimeout: Duration.seconds(30),
      },
    ),
    { excludeTestServices: true, timeout: "60 seconds" },
  )((it) => {
    it.effect(
      "reports the source's picture for direct play, the same picture for a remux, and the smaller one a startup fallback delivers",
      () =>
        Effect.gen(function* () {
          const server = yield* MediaTestServer.Service;
          const workspace = yield* FixtureWorkspace.Service;
          const tools = yield* MediaTools.Service;
          const scanner = yield* LibraryScanner.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const recording = yield* PlaybackReporter.Recording;
          const { library } = workspace;

          const negotiate = (fileId: string, sid: string, capabilities: ClientCapabilities) =>
            HttpClient.execute(
              HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
                HttpClientRequest.bodyJsonUnsafe({
                  token: signTestToken({ fid: fileId, sid }),
                  capabilities,
                }),
              ),
            ).pipe(
              Effect.flatMap((response) => response.json),
              Effect.flatMap(decodeNegotiation),
              Effect.orDie,
            );

          const directId = server.fileId("movies", library.directMovie);
          const direct = yield* negotiate(directId, "direct-mode-chosen", directScreen);
          const remux = yield* negotiate(directId, "remux-mode-chosen", remuxScreen);

          // 2560x1440 MPEG-2: QSV plans 2560x1440, fails on its first fragment, and falls back to
          // software at 1920x1080. Stream.started must record the 1920x1080 output that really ran.
          const wideLibrary = LibraryId.make("wide-startup");
          const wideRoot = path.join(workspace.root, "wide-startup");
          const wideRelative = "Wide Startup (2020)/Wide Startup (2020).mkv";
          const wideOutput = path.join(wideRoot, wideRelative);

          yield* fs.makeDirectory(path.dirname(wideOutput), { recursive: true });
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=2560x1440:rate=24:duration=12",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=48000:duration=12",
            "-c:v",
            "mpeg2video",
            "-q:v",
            "8",
            "-g",
            "24",
            "-c:a",
            "aac",
            wideOutput,
          ]);
          yield* scanner.scan({ libraryId: wideLibrary, root: wideRoot, mode: "incremental" });

          const fallback = yield* negotiate(
            MemoryLibrary.fileIdOf(wideLibrary, wideRelative),
            "fallback-mode-chosen",
            wideBrowser,
          );

          assert.strictEqual(direct.mode, "direct");
          assert.strictEqual(remux.mode, "remux");
          assert.strictEqual(fallback.mode, "transcode-software");
          assert.deepStrictEqual(fallback.video, {
            codec: "h264",
            width: 1920,
            height: 1080,
            dynamicRange: "sdr",
          });

          const chosen = (yield* recording.events).filter(
            PlaybackReporter.PlaybackEvent.guards.ModeChosen,
          );

          const bySession = (sid: string) => chosen.find((event) => event.sessionId === sid);

          const directEvent = bySession("direct-mode-chosen");
          const remuxEvent = bySession("remux-mode-chosen");
          const fallbackEvent = bySession("fallback-mode-chosen");

          assert.deepStrictEqual(directEvent?.sourceVideo, direct.video);
          assert.isUndefined(directEvent?.outputVideo);

          assert.deepStrictEqual(remuxEvent?.sourceVideo, remux.video);
          assert.deepStrictEqual(remuxEvent?.outputVideo, remux.video);

          assert.deepStrictEqual(fallbackEvent?.sourceVideo, {
            codec: "mpeg2video",
            width: 2560,
            height: 1440,
            dynamicRange: "sdr",
          });

          const switched = (yield* recording.events).find(
            PlaybackReporter.PlaybackEvent.guards.ModeChanged,
          );

          assert.deepStrictEqual(switched?.outputVideo, fallback.video);
          assert.deepStrictEqual(fallbackEvent?.outputVideo, {
            codec: "h264",
            width: 1920,
            height: 1080,
            dynamicRange: "sdr",
          });
        }),
      120_000,
    );
  });

  layer(
    MediaTestServer.layer({ FFMPEG_PATH: startsLateThenStalls }).pipe(
      Layer.provide(Layer.succeed(StreamSessions.PollInterval, Duration.minutes(5))),
    ),
    { excludeTestServices: true, timeout: "60 seconds" },
  )((it) => {
    it.effect(
      "answers waiting init and segment requests when the first fragment is written, not on the next poll or fragment",
      () =>
        Effect.gen(function* () {
          const server = yield* MediaTestServer.Service;
          const { library } = yield* FixtureWorkspace.Service;
          const token = signTestToken({ fid: server.fileId("movies", library.directMovie) });

          const negotiated = yield* HttpClient.execute(
            HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ token, capabilities: smallScreen }),
            ),
          ).pipe(
            Effect.flatMap((response) => response.json),
            Effect.flatMap(decodeNegotiation),
            Effect.orDie,
          );

          assert.strictEqual(negotiated.mode, "transcode-software");
          const url = new URL(negotiated.url);

          const file = (name: string) =>
            `${server.baseUrl}${url.pathname.replace(/index\.m3u8$/u, name)}${url.search}`;

          const [init, first] = yield* Effect.all(
            [HttpClient.get(file("init.mp4")), HttpClient.get(file("0.m4s"))],
            { concurrency: "unbounded" },
          ).pipe(Effect.timeout("20 seconds"), Effect.orDie);

          assert.strictEqual(init.status, 200, "init segment");
          assert.strictEqual(first.status, 200, "first segment");
          assert.isAbove((yield* first.arrayBuffer.pipe(Effect.orDie)).byteLength, 0);
        }),
      60_000,
    );
  });

  layer(MediaTestServer.layer(), { excludeTestServices: true, timeout: "60 seconds" })((it) => {
    it.effect(
      "starts each copied fragment where the previous one ends, even when the last frame's own duration would overshoot",
      () =>
        Effect.gen(function* () {
          const workspace = yield* FixtureWorkspace.Service;
          const tools = yield* MediaTools.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = path.join(workspace.root, "vfr");
          const output = path.join(root, "hls");
          const steady = path.join(root, "steady.mkv");
          const variable = path.join(root, "variable.mkv");

          yield* fs.makeDirectory(output, { recursive: true });
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x180:rate=24:duration=24",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-bf",
            "0",
            "-g",
            "1000",
            "-sc_threshold",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-force_key_frames",
            `0,4,8,12,${String(LATE_KEYFRAME)},16,20`,
            steady,
          ]);
          // The frame before the keyframe at 383/24 s moves to 3 ms before it, so it keeps its
          // 41 ms duration. ffmpeg 7.1 to 9.0 let the fragment it ends run 38 ms past that
          // keyframe, and 9.1 ends it there.
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-i",
            steady,
            "-c",
            "copy",
            "-bsf:v",
            `setts=ts='if(eq(N\\,382)\\,round(${String(LATE_KEYFRAME - 0.003)}/TB)\\,TS)'`,
            variable,
          ]);
          yield* tools.ffmpeg(
            hlsCommand({
              input: variable,
              sourceStart: 0,
              from: 0,
              videoIndex: 0,
              videoCodec: "h264",
              video: VideoPlan.Copy({ dolbyVision: "none" }),
              audio: AudioPlan.None(),
              audioCodec: "",
              copiedAudioEnd: undefined,
              segmentStarts: [0, 4, 8, 12, 16, 20],
              files: {},
              previousStart: undefined,
              outputDirectory: output,
            }).args,
          );

          const names = (yield* fs.readDirectory(output))
            .flatMap((name) => /^f(\d+)\.m4s$/u.exec(name)?.[1] ?? [])
            .map(Number)
            .toSorted((left, right) => left - right);

          const timing = videoTiming(yield* fs.readFile(path.join(output, "init.mp4")));

          assert.isDefined(timing, "the run's init segment has no video");

          const spans = yield* Effect.forEach(names, (number) =>
            fs
              .readFile(path.join(output, `f${String(number)}.m4s`))
              .pipe(Effect.map((bytes) => fragmentSpan(timing, bytes))),
          );

          assert.isTrue(
            spans.some(
              (span) =>
                span !== undefined && span.start < 12.1 && (span.end ?? 0) > LATE_KEYFRAME - 0.001,
            ),
            "the fragment before the late keyframe reaches it",
          );

          // A fragment whose first frame is presented a tick before it is decoded starts that tick
          // before the previous one's samples end.
          for (const [index, span] of spans.entries()) {
            if (index === 0) continue;

            const ticks =
              ((span?.start ?? Number.NaN) - (spans[index - 1]?.end ?? Number.NaN)) *
              timing.timescale;

            assert.isAtMost(
              Math.abs(Math.round(ticks)),
              1,
              `f${String(index)} starts where f${String(index - 1)} ends`,
            );
          }
        }),
      60_000,
    );
  });

  layer(
    MediaTestServer.layer({ FFMPEG_PATH: failsAfterFirstFragment }, { mediaTools: notingHlsEnd }),
    { excludeTestServices: true, timeout: "60 seconds" },
  )((it) => {
    it.effect(
      "serves a whole segment from a software run that failed right after writing it",
      () =>
        Effect.gen(function* () {
          const server = yield* MediaTestServer.Service;
          const { library } = yield* FixtureWorkspace.Service;
          const token = signTestToken({ fid: server.fileId("movies", library.directMovie) });

          const negotiated = yield* HttpClient.execute(
            HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ token, capabilities: smallScreen }),
            ),
          ).pipe(
            Effect.flatMap((response) => response.json),
            Effect.flatMap(decodeNegotiation),
            Effect.orDie,
          );

          yield* Deferred.await(hlsRunEnded).pipe(Effect.timeout("20 seconds"), Effect.orDie);

          const url = new URL(negotiated.url);

          const segment = yield* HttpClient.get(
            `${server.baseUrl}${url.pathname.replace(/index\.m3u8$/u, "0.m4s")}${url.search}`,
          ).pipe(Effect.orDie);

          assert.strictEqual(segment.status, 200, "the segment the run finished");
        }),
      60_000,
    );
  });

  layer(
    MediaTestServer.layer(
      { FFMPEG_PATH: stallsAfterTwoFragments },
      { fileSystem: flakyFirstFragment },
    ),
    { excludeTestServices: true, timeout: "60 seconds" },
  )((it) => {
    it.effect(
      "waits for a fragment that failed to read before serving the segment it belongs to",
      () =>
        Effect.gen(function* () {
          const server = yield* MediaTestServer.Service;
          const workspace = yield* FixtureWorkspace.Service;
          const tools = yield* MediaTools.Service;
          const scanner = yield* LibraryScanner.Service;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const library = LibraryId.make("half-second-gops");
          const root = path.join(workspace.root, "half-second-gops");
          const source = path.join(root, HALF_SECOND_GOPS);

          yield* fs.makeDirectory(path.dirname(source), { recursive: true });
          yield* tools.ffmpeg([
            "-hide_banner",
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=320x180:rate=24:duration=6",
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-g",
            "12",
            "-sc_threshold",
            "0",
            "-pix_fmt",
            "yuv420p",
            "-an",
            source,
          ]);
          yield* scanner.scan({ libraryId: library, root, mode: "incremental" });

          const token = signTestToken({ fid: MemoryLibrary.fileIdOf(library, HALF_SECOND_GOPS) });

          const negotiated = yield* HttpClient.execute(
            HttpClientRequest.post(`${server.baseUrl}/api/playback/negotiate`).pipe(
              HttpClientRequest.bodyJsonUnsafe({ token, capabilities: remuxScreen }),
            ),
          ).pipe(
            Effect.flatMap((response) => response.json),
            Effect.flatMap(decodeNegotiation),
            Effect.orDie,
          );

          assert.strictEqual(negotiated.mode, "remux");
          unreadable.firstFragmentOpens = 2;

          const url = new URL(negotiated.url);

          const segment = yield* HttpClient.get(
            `${server.baseUrl}${url.pathname.replace(/index\.m3u8$/u, "0.m4s")}${url.search}`,
          ).pipe(
            Effect.flatMap((response) => response.arrayBuffer),
            Effect.timeout("20 seconds"),
            Effect.orDie,
          );

          const run = path.join(server.transcodeDir, negotiated.streamId ?? "", "1");

          const whole = yield* Effect.forEach(["f0.m4s", "f1.m4s"], (name) =>
            fs.stat(path.join(run, name)).pipe(Effect.map((info) => Number(info.size))),
          ).pipe(Effect.orDie);

          assert.strictEqual(
            segment.byteLength,
            whole.reduce((total, size) => total + size, 0),
            "segment 0 holds both of its fragments",
          );
          assert.strictEqual(unreadable.firstFragmentOpens, 0, "the first fragment failed to read");
        }),
      60_000,
    );
  });
});
