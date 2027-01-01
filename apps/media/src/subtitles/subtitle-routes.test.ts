import { createServer } from "node:http";
import { join } from "node:path";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { MediaFileId, TitleId, UserId } from "@lar-media/contracts/ids";
import { MediaFileNotFound } from "@lar-media/contracts/media-playback";
import { SavedSubtitle, type SubtitleMatch } from "@lar-media/contracts/models/catalog";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Context, Duration, Effect, FileSystem, Layer, Ref, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { serve } from "../http/http-server.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import * as FakeCore from "../testing/fake-core.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import * as OpenSubtitles from "./opensubtitles.ts";
import * as SubtitleRoutes from "./subtitle-routes.ts";
import type { TimeInterval } from "./timing-estimator.ts";

const hasFfmpeg = await ffmpegAvailable();

const SPEECH_BURSTS: ReadonlyArray<TimeInterval> = [
  { startMs: 3_000, endMs: 4_600 },
  { startMs: 7_200, endMs: 8_900 },
  { startMs: 11_500, endMs: 13_100 },
  { startMs: 16_800, endMs: 18_300 },
  { startMs: 21_400, endMs: 23_200 },
  { startMs: 26_100, endMs: 27_600 },
  { startMs: 30_900, endMs: 32_700 },
  { startMs: 35_400, endMs: 37_000 },
  { startMs: 39_600, endMs: 41_300 },
  { startMs: 43_000, endMs: 44_600 },
];

const speechFilterExpr = (bursts: ReadonlyArray<TimeInterval>): string =>
  bursts
    .map(
      (item) => `between(t,${(item.startMs / 1000).toFixed(3)},${(item.endMs / 1000).toFixed(3)})`,
    )
    .join("+");

const pad2 = (value: number): string => String(value).padStart(2, "0");

const pad3 = (value: number): string => String(value).padStart(3, "0");

const formatSrtMs = (ms: number): string => {
  const clamped = Math.max(0, Math.round(ms));
  const millis = clamped % 1000;
  const totalSeconds = Math.floor(clamped / 1000);
  const seconds = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const minutes = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);

  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${pad3(millis)}`;
};

const buildSrt = (intervals: ReadonlyArray<TimeInterval>): string =>
  intervals
    .map(
      (item, index) =>
        `${String(index + 1)}\n${formatSrtMs(item.startMs)} --> ${formatSrtMs(item.endMs)}\nLine ${String(index + 1)}\n`,
    )
    .join("\n");

const decodeSaved = Schema.decodeUnknownEffect(Schema.toCodecJson(SavedSubtitle));

interface CommandBody {
  readonly fileId: MediaFileId;
  readonly providerId?: number;
  readonly id?: string;
  readonly offsetMs?: number;
  readonly rateScale?: number;
  readonly reset?: boolean;
  readonly auto?: boolean;
}

const postCommand = Effect.fn(function* (baseUrl: string, path: string, body: CommandBody) {
  const response = yield* HttpClient.execute(
    HttpClientRequest.post(`${baseUrl}${path}`).pipe(
      HttpClientRequest.setHeader("authorization", "Bearer test-token"),
      HttpClientRequest.bodyJsonUnsafe(body),
    ),
  );

  const json = yield* response.json;

  return { status: response.status, body: json };
}, Effect.orDie);

describe.skipIf(!hasFfmpeg)("subtitle command routes (HTTP integration)", () => {
  layer(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer), { excludeTestServices: true })(
    (scoped) => {
      scoped.effect(
        "handles search, download (moviehash fast-path + auto-audio), setTiming (manual, auto, semaphore, reset), and remove",
        () =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const root = yield* fs.makeTempDirectoryScoped({ prefix: "subtitle-routes-" });
            const libraryDir = join(root, "library");
            const dataDir = join(root, "data");
            const moviePath = join(libraryDir, "Speech (2024).mkv");

            yield* fs.makeDirectory(libraryDir, { recursive: true });
            yield* fs.makeDirectory(dataDir, { recursive: true });

            const configLayer = testConfigLayer({
              LIBRARY_ROOTS: libraryDir,
              DATA_DIR: dataDir,
              OPENSUBTITLES_API_KEY: "test-opensubtitles-key",
            });

            const toolsContext = yield* Layer.build(
              MediaTools.layer.pipe(Layer.provide(configLayer)),
            );

            const tools = Context.get(toolsContext, MediaTools.Service);

            yield* tools.ffmpeg([
              "-hide_banner",
              "-nostdin",
              "-v",
              "error",
              "-y",
              "-f",
              "lavfi",
              "-i",
              `aevalsrc=exprs='0.5*sin(2*PI*440*t)*(${speechFilterExpr(SPEECH_BURSTS)})':s=16000:d=48`,
              "-c:a",
              "aac",
              moviePath,
            ]);

            const fileId = MediaFileId.make("file-sub-routes-1");
            const titleId = TitleId.make("title-sub-routes-1");
            const tracksRef = yield* Ref.make<ReadonlyArray<typeof SavedSubtitle.Type>>([]);
            const invalidationsRef = yield* Ref.make<ReadonlyArray<MediaFileId>>([]);
            const inFlightFfmpegRef = yield* Ref.make(0);
            const peakSilenceDetectRef = yield* Ref.make(0);
            const silenceDetectCallsRef = yield* Ref.make(0);

            const lateSrt = buildSrt(
              SPEECH_BURSTS.map((item) => ({
                startMs: item.startMs + 2_600,
                endMs: item.endMs + 2_600,
              })),
            );

            const cannedMatches: ReadonlyArray<typeof SubtitleMatch.Type> = [
              {
                providerId: 101,
                language: "en",
                title: "Speech.2024.ExactHash.srt",
                hearingImpaired: false,
                moviehashMatch: true,
              },
              {
                providerId: 202,
                language: "en",
                title: "Speech.2024.TitleOnly.srt",
                hearingImpaired: false,
                moviehashMatch: false,
              },
            ];

            const instrumentedTools: MediaTools.Interface = {
              ...tools,
              ffmpeg: (args, options) => {
                const isSilenceScan = args.some((arg) => arg.includes("silencedetect"));

                if (!isSilenceScan) return tools.ffmpeg(args, options);

                return Effect.acquireUseRelease(
                  Effect.gen(function* () {
                    yield* Ref.update(silenceDetectCallsRef, (count) => count + 1);
                    const now = yield* Ref.updateAndGet(inFlightFfmpegRef, (count) => count + 1);
                    yield* Ref.update(peakSilenceDetectRef, (peak) => Math.max(peak, now));
                  }),
                  () => tools.ffmpeg(args, options),
                  () => Ref.update(inFlightFfmpegRef, (count) => Math.max(0, count - 1)),
                );
              },
            };

            const coreCallersLayer = Layer.succeed(
              CoreCallers.Service,
              CoreCallers.Service.of({
                authorize: () =>
                  Effect.succeed({
                    sessionId: "sess-1",
                    userId: UserId.make("user-1"),
                    role: "admin",
                    scopes: ["manage", "admin"],
                    deviceId: null,
                  }),
              }),
            );

            const core = yield* FakeCore.makeFakeCore([
              FakeCore.reply(serverFunctions.subtitleTarget, () =>
                Ref.get(tracksRef).pipe(
                  Effect.map((tracks) => ({
                    titleId,
                    episodeId: null,
                    name: "Speech",
                    year: 2024,
                    season: null,
                    episode: null,
                    tracks,
                  })),
                ),
              ),
              FakeCore.reply(serverFunctions.changeSubtitle, ({ change }) => {
                if ("remove" in change) {
                  return Ref.update(tracksRef, (tracks) =>
                    tracks.filter((track) => track.id !== change.remove),
                  ).pipe(Effect.as(null));
                }

                if ("providerId" in change) {
                  assert.isFalse("moviehashMatch" in change);

                  return Ref.update(tracksRef, (tracks) => [...tracks, change]).pipe(
                    Effect.as(change),
                  );
                }

                return Ref.modify(tracksRef, (tracks) => {
                  const found = tracks.find((track) => track.id === change.id);

                  if (found === undefined) return [null, tracks] as const;

                  const base: typeof SavedSubtitle.Type = {
                    id: found.id,
                    providerId: found.providerId,
                    language: found.language,
                    title: found.title,
                    hearingImpaired: found.hearingImpaired,
                  };

                  const updated: typeof SavedSubtitle.Type =
                    change.timing === null ? base : { ...base, timing: change.timing };

                  return [
                    updated,
                    tracks.map((track) => (track.id === change.id ? updated : track)),
                  ] as const;
                });
              }),
            ]);

            const resolverLayer = Layer.succeed(
              FileResolver.Service,
              FileResolver.Service.of({
                invalidate: (id) => Ref.update(invalidationsRef, (seen) => [...seen, id]),
                resolve: (id) =>
                  id === fileId
                    ? Effect.succeed({
                        fileId,
                        path: moviePath,
                        sizeBytes: 100_000,
                        modifiedAtMs: 1,
                        probe: {
                          container: "mkv",
                          formatName: "matroska,webm",
                          durationSeconds: 48,
                          startSeconds: 0,
                          audio: [{ index: 0, codec: "aac", channels: 1, default: true }],
                          subtitles: [],
                          chapters: [],
                        },
                        subtitles: [],
                      })
                    : Effect.fail(new MediaFileNotFound({ fileId: id })),
              }),
            );

            const openSubtitlesLayer = Layer.succeed(OpenSubtitles.Client, {
              search: () => Effect.succeed(cannedMatches),
              download: () => Effect.succeed(lateSrt),
            });

            const routes = SubtitleRoutes.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  coreCallersLayer,
                  core.layer,
                  resolverLayer,
                  openSubtitlesLayer,
                  Layer.succeed(MediaTools.Service, instrumentedTools),
                  configLayer,
                  NodeServices.layer,
                ),
              ),
            );

            const serverLayer = serve(routes).pipe(
              Layer.provideMerge(
                NodeHttpServer.layer(createServer, {
                  port: 0,
                  host: "127.0.0.1",
                  gracefulShutdownTimeout: Duration.millis(100),
                }),
              ),
            );

            const context = yield* Layer.build(serverLayer);

            const baseUrl = yield* HttpServer.addressFormattedWith((url) =>
              Effect.succeed(url),
            ).pipe(Effect.provideContext(context));

            // 1. Search exposes moviehashMatch cleanly.
            const searchRes = yield* postCommand(baseUrl, "/api/subtitles/search", { fileId });

            assert.strictEqual(searchRes.status, 200);
            assert.deepStrictEqual(searchRes.body, cannedMatches);

            // 2. Download with moviehashMatch: true skips redundant audio estimation.
            const hashDownload = yield* postCommand(baseUrl, "/api/subtitles/download", {
              fileId,
              providerId: 101,
            });

            assert.strictEqual(hashDownload.status, 200, JSON.stringify(hashDownload.body));
            const hashTrack = yield* decodeSaved(hashDownload.body).pipe(Effect.orDie);

            assert.strictEqual(hashTrack.providerId, 101);
            assert.isUndefined(hashTrack.timing);
            assert.strictEqual(yield* Ref.get(silenceDetectCallsRef), 0);
            assert.isTrue(
              yield* fs.exists(join(dataDir, "downloaded-subtitles", `${hashTrack.id}.vtt`)),
            );

            // 3. Download with moviehashMatch: false runs real auto-audio estimation and stores timing.
            const nonHashDownload = yield* postCommand(baseUrl, "/api/subtitles/download", {
              fileId,
              providerId: 202,
            });

            assert.strictEqual(nonHashDownload.status, 200);
            const autoTrack = yield* decodeSaved(nonHashDownload.body).pipe(Effect.orDie);

            assert.strictEqual(autoTrack.providerId, 202);
            assert.strictEqual(autoTrack.timing?.source, "auto-audio");
            assert.approximately(autoTrack.timing?.offsetMs ?? 0, -2_600, 150);
            assert.strictEqual(yield* Ref.get(silenceDetectCallsRef), 1);

            // 4. Manual setTiming updates offsetMs + rateScale.
            const manualRes = yield* postCommand(baseUrl, "/api/subtitles/timing", {
              fileId,
              id: hashTrack.id,
              offsetMs: 750,
              rateScale: 1.02,
            });

            assert.strictEqual(manualRes.status, 200);
            const manualTrack = yield* decodeSaved(manualRes.body).pipe(Effect.orDie);

            assert.deepStrictEqual(manualTrack.timing, {
              offsetMs: 750,
              rateScale: 1.02,
              source: "manual",
            });

            // 5. Reset clears timing cleanly.
            const resetRes = yield* postCommand(baseUrl, "/api/subtitles/timing", {
              fileId,
              id: hashTrack.id,
              reset: true,
            });

            assert.strictEqual(resetRes.status, 200);
            const resetTrack = yield* decodeSaved(resetRes.body).pipe(Effect.orDie);

            assert.isUndefined(resetTrack.timing);

            // 6. Concurrent auto: true requests succeed on demand (even on moviehash-matched track)
            // and serialize through the semaphore so peak concurrent ffmpeg scans never exceeds 1.
            const [autoOne, autoTwo] = yield* Effect.all(
              [
                postCommand(baseUrl, "/api/subtitles/timing", {
                  fileId,
                  id: hashTrack.id,
                  auto: true,
                }),
                postCommand(baseUrl, "/api/subtitles/timing", {
                  fileId,
                  id: autoTrack.id,
                  auto: true,
                }),
              ],
              { concurrency: "unbounded" },
            );

            assert.strictEqual(autoOne.status, 200);
            assert.strictEqual(autoTwo.status, 200);
            const autoOneTrack = yield* decodeSaved(autoOne.body).pipe(Effect.orDie);

            assert.strictEqual(autoOneTrack.timing?.source, "auto-audio");
            assert.approximately(autoOneTrack.timing?.offsetMs ?? 0, -2_600, 150);
            assert.strictEqual(yield* Ref.get(peakSilenceDetectRef), 1);

            // 7. Conflicting arguments are rejected with 400.
            const invalidRes = yield* postCommand(baseUrl, "/api/subtitles/timing", {
              fileId,
              id: hashTrack.id,
              reset: true,
              auto: true,
            });

            assert.strictEqual(invalidRes.status, 400);

            // 8. Remove deletes track from core and removes its VTT file from disk.
            const removeRes = yield* postCommand(baseUrl, "/api/subtitles/remove", {
              fileId,
              id: hashTrack.id,
            });

            assert.strictEqual(removeRes.status, 200);
            assert.deepStrictEqual(removeRes.body, { ok: true });
            assert.isFalse(
              yield* fs.exists(join(dataDir, "downloaded-subtitles", `${hashTrack.id}.vtt`)),
            );

            const missingRes = yield* postCommand(baseUrl, "/api/subtitles/timing", {
              fileId,
              id: hashTrack.id,
              offsetMs: 100,
            });

            assert.strictEqual(missingRes.status, 404);
            assert.isAtLeast((yield* Ref.get(invalidationsRef)).length, 5);
          }).pipe(Effect.scoped),
        60_000,
      );
    },
  );
});
