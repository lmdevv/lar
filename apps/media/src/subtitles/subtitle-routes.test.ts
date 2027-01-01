import { createServer } from "node:http";

import { NodeHttpServer, NodeServices } from "@effect/platform-node";
import { assert, describe, layer } from "@effect/vitest";
import { Forbidden, Unauthenticated } from "@lar-media/contracts/errors";
import { MediaFileId, TitleId, UserId } from "@lar-media/contracts/ids";
import { SubtitleSyncResult } from "@lar-media/contracts/models/catalog";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Ref,
  Schema,
} from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpServer } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import * as DiskCache from "../disk-cache.ts";
import * as Downloads from "../downloads/downloads.ts";
import { serve } from "../http/http-server.ts";
import * as MediaRoutes from "../http/media-routes.ts";
import { probeFile } from "../media/media-probe.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as EndedSessions from "../playback/ended-sessions.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import * as StreamOwners from "../playback/stream-owners.ts";
import * as StreamSessions from "../playback/stream-sessions.ts";
import { modifiedAtMs } from "../platform/file-info.ts";
import { makeFakeCore, reply } from "../testing/fake-core.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { signTestToken, testTokensLayer } from "../testing/test-tokens.ts";
import type { ActivityInterval } from "./signal-align.ts";
import * as SubtitleRoutes from "./subtitle-routes.ts";
import { formatVttTimestamp, parseWebVttCues } from "./subtitle-sync.ts";
import * as SubtitleConverter from "./subtitle-tracks.ts";

const hasFfmpeg = await ffmpegAvailable();

const FILE_ID = MediaFileId.make("file-sync-route");

const TITLE_ID = TitleId.make("title-sync-route");

const TRACK_ID = "d0123456789abcdef0123456789abcdef";

const SPEECH_INTERVALS: ReadonlyArray<ActivityInterval> = [
  { startMs: 3500, endMs: 5300 },
  { startMs: 7400, endMs: 9600 },
  { startMs: 12_800, endMs: 14_500 },
  { startMs: 16_300, endMs: 18_900 },
  { startMs: 22_000, endMs: 23_800 },
  { startMs: 27_400, endMs: 29_900 },
  { startMs: 32_100, endMs: 34_200 },
  { startMs: 37_800, endMs: 40_300 },
];

const buildVtt = (intervals: ReadonlyArray<ActivityInterval>): string =>
  [
    "WEBVTT",
    "",
    ...intervals.flatMap((cue, index) => [
      `${formatVttTimestamp(cue.startMs)} --> ${formatVttTimestamp(cue.endMs)}`,
      `Line ${String(index + 1)}`,
      "",
    ]),
  ].join("\n");

const buildSrt = (intervals: ReadonlyArray<ActivityInterval>): string =>
  intervals
    .map((cue, index) => {
      const start = formatVttTimestamp(cue.startMs).replace(".", ",");
      const end = formatVttTimestamp(cue.endMs).replace(".", ",");

      return `${String(index + 1)}\n${start} --> ${end}\nEmbedded ${String(index + 1)}\n`;
    })
    .join("\n");

const CALLER: CoreCallers.Caller = {
  userId: UserId.make("user_editor"),
  role: "admin",
  scopes: ["account", "movies:read", "movies:edit"],
  deviceId: null,
  sessionId: "session-editor",
};

const authLayer = Layer.succeed(
  CoreCallers.Service,
  CoreCallers.Service.of({
    authorize: (bearer, access) => {
      if (Redacted.value(bearer) !== "editor-token") {
        return Effect.fail(new Unauthenticated({ message: "Unknown token" }));
      }

      return CoreCallers.holds(CALLER, access)
        ? Effect.succeed(CALLER)
        : Effect.fail(new Forbidden({ message: `This session lacks ${access}` }));
    },
  }),
);

describe.skipIf(!hasFfmpeg)("SubtitleRoutes sync & remove", { timeout: 60_000 }, () => {
  layer(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))((it) => {
    it.effect(
      "subtitles.sync aligns from .raw.vtt, invalidates caches, resets to .raw.vtt, and subtitles.remove cleans up both files",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const http = yield* HttpClient.HttpClient;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-sub-routes-" });
          const dataDir = path.join(root, "data");
          const libraryDir = path.join(root, "library");
          const subsDir = path.join(dataDir, "downloaded-subtitles");

          yield* fs.makeDirectory(libraryDir, { recursive: true });
          yield* fs.makeDirectory(subsDir, { recursive: true });

          const configLayer = testConfigLayer({ DATA_DIR: dataDir, LIBRARY_ROOTS: libraryDir });

          const toolsCtx = yield* Layer.build(
            Layer.mergeAll(MediaTools.layer, DiskCache.layer).pipe(
              Layer.provideMerge(configLayer),
              Layer.provide(NodeServices.layer),
            ),
          );

          const tools = Context.get(toolsCtx, MediaTools.Service);
          const cache = Context.get(toolsCtx, DiskCache.Service);

          const srtPath = path.join(root, "embedded.srt");
          const mkvPath = path.join(libraryDir, "Sample.mkv");

          yield* fs.writeFileString(srtPath, buildSrt(SPEECH_INTERVALS));

          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=2:d=44",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=8000:cl=mono:d=44",
            "-i",
            srtPath,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-map",
            "2:s:0",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-c:s",
            "srt",
            "-shortest",
            mkvPath,
          ]);

          const probed = yield* probeFile(mkvPath).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          const mkvStat = yield* fs.stat(mkvPath);

          const shiftedVtt = buildVtt(
            SPEECH_INTERVALS.map((cue) => ({
              startMs: cue.startMs - 2400,
              endMs: cue.endMs - 2400,
            })),
          );

          const vttPath = path.join(subsDir, `${TRACK_ID}.vtt`);
          const rawPath = path.join(subsDir, `${TRACK_ID}.raw.vtt`);

          yield* fs.writeFileString(rawPath, shiftedVtt);
          yield* fs.writeFileString(vttPath, shiftedVtt);

          const beforeStat = yield* fs.stat(vttPath);

          const cacheKey = `sidecar:${vttPath}:${String(beforeStat.size)}:${modifiedAtMs(beforeStat)}`;

          yield* cache.write("subtitles", cacheKey, shiftedVtt);
          assert.isTrue(Option.isSome(yield* cache.read("subtitles", cacheKey, Duration.days(1))));

          const invalidated = yield* Ref.make<ReadonlyArray<string>>([]);

          const tracks = yield* Ref.make([
            {
              id: TRACK_ID,
              providerId: 42,
              language: "en",
              title: "Sample.en.srt",
              hearingImpaired: false,
            },
          ]);

          const core = yield* makeFakeCore([
            reply(serverFunctions.subtitleTarget, () =>
              Ref.get(tracks).pipe(
                Effect.map((current) => ({
                  titleId: TITLE_ID,
                  episodeId: null,
                  name: "Sample",
                  year: 2024,
                  season: null,
                  episode: null,
                  tracks: current,
                })),
              ),
            ),
            reply(serverFunctions.changeSubtitle, ({ change }) =>
              "remove" in change
                ? Ref.update(tracks, (current) =>
                    current.filter((track) => track.id !== change.remove),
                  ).pipe(Effect.as(null))
                : Effect.succeed(change),
            ),
          ]);

          const resolverLayer = Layer.succeed(
            FileResolver.Service,
            FileResolver.Service.of({
              invalidate: (fileId) => Ref.update(invalidated, (ids) => [...ids, fileId]),
              resolve: () =>
                Effect.succeed({
                  fileId: FILE_ID,
                  path: mkvPath,
                  sizeBytes: Number(mkvStat.size),
                  modifiedAtMs: modifiedAtMs(mkvStat),
                  probe: probed,
                  subtitles: [],
                }),
            }),
          );

          const httpCtx = yield* Layer.build(
            serve(SubtitleRoutes.layer).pipe(
              Layer.provide(
                Layer.mergeAll(
                  authLayer,
                  core.layer,
                  configLayer,
                  resolverLayer,
                  Layer.succeed(MediaTools.Service, tools),
                  Layer.succeed(DiskCache.Service, cache),
                ),
              ),
              Layer.provideMerge(
                NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          );

          const baseUrl = yield* HttpServer.addressFormattedWith((url) => Effect.succeed(url)).pipe(
            Effect.provide(httpCtx),
          );

          const post = (
            routePath: string,
            body: {
              readonly fileId: MediaFileId;
              readonly id: string;
              readonly mode?: "auto" | "reset";
            },
          ) =>
            http.execute(
              HttpClientRequest.post(`${baseUrl}${routePath}`).pipe(
                HttpClientRequest.setHeader("authorization", "Bearer editor-token"),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            );

          const decodeSyncResult = Schema.decodeUnknownEffect(SubtitleSyncResult);

          // 1. Run `subtitles.sync` (mode: "auto")
          const syncRes = yield* post("/api/subtitles/sync", {
            fileId: FILE_ID,
            id: TRACK_ID,
            mode: "auto",
          });

          assert.strictEqual(syncRes.status, 200);
          const syncJson = yield* decodeSyncResult(yield* syncRes.json);

          assert.strictEqual(syncJson.status, "aligned");
          assert.strictEqual(syncJson.method, "embedded-subtitle");
          assert.closeTo(syncJson.offsetMs, 2400, 50);

          // Cache and FileResolver were invalidated, .raw.vtt is unchanged, .vtt is aligned.
          assert.isTrue(Option.isNone(yield* cache.read("subtitles", cacheKey, Duration.days(1))));
          assert.deepStrictEqual(yield* Ref.get(invalidated), [FILE_ID]);
          assert.strictEqual(yield* fs.readFileString(rawPath), shiftedVtt);

          const alignedVtt = yield* fs.readFileString(vttPath);
          const alignedCues = parseWebVttCues(alignedVtt);

          assert.closeTo(alignedCues[0]?.startMs ?? 0, SPEECH_INTERVALS[0]?.startMs ?? 0, 50);

          // 2. Run `subtitles.sync` (mode: "reset")
          const resetRes = yield* post("/api/subtitles/sync", {
            fileId: FILE_ID,
            id: TRACK_ID,
            mode: "reset",
          });

          assert.strictEqual(resetRes.status, 200);
          const resetJson = yield* decodeSyncResult(yield* resetRes.json);

          assert.strictEqual(resetJson.status, "reset");
          assert.strictEqual(resetJson.method, "reset");
          assert.strictEqual(yield* fs.readFileString(vttPath), shiftedVtt);

          // 3. Run `subtitles.remove` and verify BOTH `.vtt` and `.raw.vtt` are deleted.
          const removeRes = yield* post("/api/subtitles/remove", {
            fileId: FILE_ID,
            id: TRACK_ID,
          });

          assert.strictEqual(removeRes.status, 200);
          assert.isFalse(yield* fs.exists(vttPath));
          assert.isFalse(yield* fs.exists(rawPath));
        }),
    );

    it.effect(
      "keeps unrelated subtitles.remove unblocked during slow sync, returns 404 with zero orphans on same-track remove + sync, and serves downloaded tracks with no-store",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const http = yield* HttpClient.HttpClient;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "media-sub-race-" });
          const dataDir = path.join(root, "data");
          const libraryDir = path.join(root, "library");
          const subsDir = path.join(dataDir, "downloaded-subtitles");

          yield* fs.makeDirectory(libraryDir, { recursive: true });
          yield* fs.makeDirectory(subsDir, { recursive: true });

          const configLayer = testConfigLayer({ DATA_DIR: dataDir, LIBRARY_ROOTS: libraryDir });

          const toolsCtx = yield* Layer.build(
            Layer.mergeAll(MediaTools.layer, DiskCache.layer).pipe(
              Layer.provideMerge(configLayer),
              Layer.provide(NodeServices.layer),
            ),
          );

          const tools = Context.get(toolsCtx, MediaTools.Service);
          const cache = Context.get(toolsCtx, DiskCache.Service);

          const srtPath = path.join(root, "embedded.srt");
          const mkvPath = path.join(libraryDir, "Sample.mkv");

          yield* fs.writeFileString(srtPath, buildSrt(SPEECH_INTERVALS));

          yield* tools.ffmpeg([
            "-nostdin",
            "-v",
            "error",
            "-y",
            "-f",
            "lavfi",
            "-i",
            "color=c=black:s=64x64:r=2:d=44",
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=8000:cl=mono:d=44",
            "-i",
            srtPath,
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-map",
            "2:s:0",
            "-c:v",
            "mpeg4",
            "-c:a",
            "aac",
            "-c:s",
            "srt",
            "-shortest",
            mkvPath,
          ]);

          const probed = yield* probeFile(mkvPath).pipe(
            Effect.provideService(MediaTools.Service, tools),
          );

          const mkvStat = yield* fs.stat(mkvPath);

          const shiftedVtt = buildVtt(
            SPEECH_INTERVALS.map((cue) => ({
              startMs: cue.startMs - 2400,
              endMs: cue.endMs - 2400,
            })),
          );

          const fileA = MediaFileId.make("file-A");
          const fileB = MediaFileId.make("file-B");
          const trackA = TRACK_ID;
          const trackB = "dffffffffffffffffffffffffffffffff";
          const vttPathA = path.join(subsDir, `${trackA}.vtt`);
          const rawPathA = path.join(subsDir, `${trackA}.raw.vtt`);
          const vttPathB = path.join(subsDir, `${trackB}.vtt`);
          const rawPathB = path.join(subsDir, `${trackB}.raw.vtt`);

          yield* fs.writeFileString(rawPathA, shiftedVtt);
          yield* fs.writeFileString(vttPathA, shiftedVtt);
          yield* fs.writeFileString(rawPathB, shiftedVtt);
          yield* fs.writeFileString(vttPathB, shiftedVtt);

          interface StoredTrack {
            readonly id: string;
            readonly providerId: number;
            readonly language: string;
            readonly title: string;
            readonly hearingImpaired: boolean;
          }

          const tracksByFile = yield* Ref.make<ReadonlyMap<string, ReadonlyArray<StoredTrack>>>(
            new Map([
              [
                fileA,
                [
                  {
                    id: trackA,
                    providerId: 42,
                    language: "en",
                    title: "SampleA.en.srt",
                    hearingImpaired: false,
                  },
                ],
              ],
              [
                fileB,
                [
                  {
                    id: trackB,
                    providerId: 43,
                    language: "en",
                    title: "SampleB.en.srt",
                    hearingImpaired: false,
                  },
                ],
              ],
            ]),
          );

          const core = yield* makeFakeCore([
            reply(serverFunctions.subtitleTarget, ({ fileId }) =>
              Ref.get(tracksByFile).pipe(
                Effect.map((byFile) => ({
                  titleId: TITLE_ID,
                  episodeId: null,
                  name: "Sample",
                  year: 2024,
                  season: null,
                  episode: null,
                  tracks: byFile.get(fileId) ?? [],
                })),
              ),
            ),
            reply(serverFunctions.changeSubtitle, ({ fileId, change }) =>
              "remove" in change
                ? Ref.update(tracksByFile, (byFile) => {
                    const next = new Map(byFile);

                    next.set(
                      fileId,
                      (next.get(fileId) ?? []).filter((track) => track.id !== change.remove),
                    );

                    return next;
                  }).pipe(Effect.as(null))
                : Effect.succeed(change),
            ),
          ]);

          interface SyncGate {
            readonly entered: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          }

          const syncGate = yield* Ref.make(Option.none<SyncGate>());

          const gatedTools = MediaTools.Service.of({
            ...tools,
            startFfmpegPiped: (args, onStdout, options) =>
              Effect.gen(function* () {
                const gate = yield* Ref.getAndSet(syncGate, Option.none());

                if (Option.isSome(gate)) {
                  yield* Deferred.succeed(gate.value.entered, undefined);
                  yield* Deferred.await(gate.value.release);
                }

                return yield* tools.startFfmpegPiped(args, onStdout, options);
              }),
          });

          const resolverLayer = Layer.succeed(
            FileResolver.Service,
            FileResolver.Service.of({
              resolve: (fileId) =>
                Ref.get(tracksByFile).pipe(
                  Effect.map((byFile) => ({
                    fileId,
                    path: mkvPath,
                    sizeBytes: Number(mkvStat.size),
                    modifiedAtMs: modifiedAtMs(mkvStat),
                    probe: probed,
                    downloads: byFile.get(fileId) ?? [],
                    subtitles: [],
                  })),
                ),
            }),
          );

          const converterLayer = SubtitleConverter.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(MediaTools.Service, tools),
                Layer.succeed(DiskCache.Service, cache),
                configLayer,
                NodeServices.layer,
              ),
            ),
          );

          const unusedSessions = Layer.succeed(
            StreamSessions.Service,
            StreamSessions.Service.of({
              negotiate: () => Effect.die("unused"),
              playlist: () => Effect.die("unused"),
              init: () => Effect.die("unused"),
              segment: () => Effect.die("unused"),
              seek: () => Effect.die("unused"),
              stop: () => Effect.void,
              openStream: () => Effect.succeedNone,
              activeCount: Effect.succeed(0),
              runsAwaitingExit: Effect.succeed(0),
            }),
          );

          const unusedDownloads = Layer.succeed(
            Downloads.Service,
            Downloads.Service.of({
              prepare: () => Effect.die("unused"),
              output: () => Effect.succeedNone,
            }),
          );

          const httpCtx = yield* Layer.build(
            serve(Layer.mergeAll(SubtitleRoutes.layer, MediaRoutes.layer)).pipe(
              Layer.provide(
                Layer.mergeAll(
                  authLayer,
                  core.layer,
                  configLayer,
                  resolverLayer,
                  converterLayer,
                  testTokensLayer.pipe(Layer.provide(EndedSessions.layerNone)),
                  unusedSessions,
                  StreamOwners.layer,
                  unusedDownloads,
                  Layer.succeed(MediaTools.Service, gatedTools),
                  Layer.succeed(DiskCache.Service, cache),
                ),
              ),
              Layer.provideMerge(
                NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" }),
              ),
              Layer.provide(NodeServices.layer),
            ),
          );

          const baseUrl = yield* HttpServer.addressFormattedWith((url) => Effect.succeed(url)).pipe(
            Effect.provide(httpCtx),
          );

          const post = (
            routePath: string,
            body: {
              readonly fileId: MediaFileId;
              readonly id: string;
              readonly mode?: "auto" | "reset";
            },
          ) =>
            http.execute(
              HttpClientRequest.post(`${baseUrl}${routePath}`).pipe(
                HttpClientRequest.setHeader("authorization", "Bearer editor-token"),
                HttpClientRequest.bodyJsonUnsafe(body),
              ),
            );

          // 1. Downloaded track returns `cache-control: no-store`, embedded track keeps `SEGMENT_CACHE`.
          const token = signTestToken({ fid: fileA, sid: "sub-cache-check" });

          const downloadedRes = yield* http.execute(
            HttpClientRequest.get(
              `${baseUrl}/media/subtitles/${fileA}/${trackA}.vtt?token=${encodeURIComponent(token)}`,
            ),
          );

          assert.strictEqual(downloadedRes.status, 200);
          assert.strictEqual(downloadedRes.headers["cache-control"], "no-store");

          const embeddedTrackIndex = probed.subtitles[0]?.index ?? 2;

          const embeddedRes = yield* http.execute(
            HttpClientRequest.get(
              `${baseUrl}/media/subtitles/${fileA}/e${String(embeddedTrackIndex)}.vtt?token=${encodeURIComponent(token)}`,
            ),
          );

          assert.strictEqual(embeddedRes.status, 200);
          assert.strictEqual(embeddedRes.headers["cache-control"], "private, max-age=3600");

          // 2. Unrelated `subtitles.remove` on `file-B`/`trackB` completes immediately (< 200 ms)
          // while `subtitles.sync` on `file-A`/`trackA` is held inside `syncWebVtt`.
          const unrelatedGate: SyncGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };

          yield* Ref.set(syncGate, Option.some(unrelatedGate));

          const syncAFiber = yield* Effect.forkChild(
            post("/api/subtitles/sync", {
              fileId: fileA,
              id: trackA,
              mode: "auto",
            }),
          );

          yield* Deferred.await(unrelatedGate.entered);

          const removeBStart = performance.now();

          const removeBRes = yield* post("/api/subtitles/remove", {
            fileId: fileB,
            id: trackB,
          });

          const removeBElapsedMs = performance.now() - removeBStart;

          assert.strictEqual(removeBRes.status, 200);
          assert.isBelow(removeBElapsedMs, 200);
          assert.isFalse(yield* fs.exists(vttPathB));
          assert.isFalse(yield* fs.exists(rawPathB));

          yield* Deferred.succeed(unrelatedGate.release, undefined);
          const syncARes = yield* Fiber.join(syncAFiber);

          assert.strictEqual(syncARes.status, 200);

          // 3. Concurrent `subtitles.remove` + `subtitles.sync` on the same track (`file-A`/`trackA`)
          // returns 404 from `sync` and leaves zero orphaned `.vtt`/`.raw.vtt` files on disk
          // (including when `.raw.vtt` was absent before `sync` started).
          yield* fs.writeFileString(vttPathA, shiftedVtt);
          yield* fs.remove(rawPathA, { force: true });

          const sameTrackGate: SyncGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };

          yield* Ref.set(syncGate, Option.some(sameTrackGate));

          const sameSyncFiber = yield* Effect.forkChild(
            post("/api/subtitles/sync", {
              fileId: fileA,
              id: trackA,
              mode: "auto",
            }),
          );

          yield* Deferred.await(sameTrackGate.entered);

          const sameRemoveRes = yield* post("/api/subtitles/remove", {
            fileId: fileA,
            id: trackA,
          });

          assert.strictEqual(sameRemoveRes.status, 200);
          yield* Deferred.succeed(sameTrackGate.release, undefined);

          const sameSyncRes = yield* Fiber.join(sameSyncFiber);

          assert.strictEqual(sameSyncRes.status, 404);
          assert.isFalse(yield* fs.exists(vttPathA));
          assert.isFalse(yield* fs.exists(rawPathA));
        }),
    );
  });
});
