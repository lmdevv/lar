import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { MediaFileId, TitleId } from "@lar-media/contracts/ids";
import { type SavedSubtitle, SubtitleMatch } from "@lar-media/contracts/models/catalog";
import { mediaCommands } from "@lar-media/contracts/media-commands";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import {
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Ref,
  Schema,
  type Scope,
} from "effect";
import { HttpRouter } from "effect/http";

import * as AlignmentProvider from "../alignment/provider.ts";
import {
  type FakeAlignmentReply,
  startFakeAlignmentServer,
} from "../alignment/testing/fake-alignment-server.ts";
import { parseWebVtt } from "../alignment/webvtt.ts";
import * as CoreCallers from "../core/core-callers.ts";
import * as DiskCache from "../disk-cache.ts";
import * as Hardening from "../http/hardening.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import { makeFakeCore, reply } from "../testing/fake-core.ts";
import { ffmpegAvailable } from "../testing/fixture-library.ts";
import { testConfigLayer } from "../testing/test-config.ts";
import { computeMovieHash } from "./moviehash.ts";
import * as SubtitleRoutes from "./subtitle-routes.ts";

const hasFfmpeg = await ffmpegAvailable();

const FILE_ID = MediaFileId.make("file-1");

const TITLE_ID = TitleId.make("title-1");

const DRIFTED_SRT = [
  "1",
  "00:00:01,000 --> 00:00:03,000",
  "Welcome back to the station tonight",
  "",
  "2",
  "00:00:04,000 --> 00:00:06,000",
  "Prepare the engines for departure now",
  "",
].join("\n");

const EMBEDDED_REF_SRT = [
  "1",
  "00:00:06,000 --> 00:00:08,000",
  "Bienvenue a la gare ce soir",
  "",
  "2",
  "00:00:09,000 --> 00:00:11,000",
  "Preparez les moteurs maintenant",
  "",
].join("\n");

interface FakeOpenSubtitlesRequest {
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
}

const startFakeOpenSubtitles = (options: {
  readonly expectedHash: string;
  readonly srtBody: string;
}): Effect.Effect<
  { readonly url: string; readonly requests: () => ReadonlyArray<FakeOpenSubtitlesRequest> },
  never,
  Scope.Scope
> =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly server: ReturnType<typeof createServer>;
          readonly url: string;
          readonly captured: Array<FakeOpenSubtitlesRequest>;
        }>((resolve, reject) => {
          const captured: Array<FakeOpenSubtitlesRequest> = [];
          let baseUrl = "";

          const server = createServer((req, res) => {
            const parsed = new URL(req.url ?? "/", "http://127.0.0.1");

            if (parsed.pathname === "/subtitles") {
              const query = Object.fromEntries(parsed.searchParams.entries());
              captured.push({ path: parsed.pathname, query });

              const sentHash = parsed.searchParams.get("moviehash");
              const isHashMatch = sentHash === options.expectedHash;

              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  data: [
                    {
                      attributes: {
                        language: "en",
                        hearing_impaired: false,
                        moviehash_match: false,
                        files: [{ file_id: 101, file_name: "Generic.Release.srt" }],
                      },
                    },
                    {
                      attributes: {
                        language: "en",
                        hearing_impaired: null,
                        moviehash_match: null,
                        files: [{ file_id: 150, file_name: "Nullable.Hash.srt" }],
                      },
                    },
                    {
                      attributes: {
                        language: "en",
                        hearing_impaired: false,
                        moviehash_match: isHashMatch,
                        files: [{ file_id: 202, file_name: "Exact.Hash.Cut.srt" }],
                      },
                    },
                  ],
                }),
              );

              return;
            }

            if (parsed.pathname === "/download") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ link: `${baseUrl}/files/202.srt` }));

              return;
            }

            if (parsed.pathname === "/files/202.srt") {
              res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
              res.end(options.srtBody);

              return;
            }

            res.writeHead(404);
            res.end();
          });

          server.on("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const addr = server.address();

            if (addr === null || Predicate.isString(addr)) {
              reject(new Error("Expected TCP address"));

              return;
            }

            const info: AddressInfo = addr;
            baseUrl = `http://127.0.0.1:${String(info.port)}`;
            resolve({ server, url: baseUrl, captured });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => {
              resolve();
            });
          }),
      ),
  ).pipe(Effect.map(({ url, captured }) => ({ url, requests: () => [...captured] })));

const makeMkvFixture = Effect.fnUntraced(function* (
  tools: MediaTools.Interface,
  fs: FileSystem.FileSystem,
  dir: string,
  options: { readonly audioLang: string; readonly withEmbeddedSub: boolean },
) {
  const mkvPath = join(dir, "Movie (2024).mkv");

  if (options.withEmbeddedSub) {
    const subPath = join(dir, "embedded.srt");
    yield* fs.writeFileString(subPath, EMBEDDED_REF_SRT);

    yield* tools.ffmpeg([
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:d=12:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=12",
      "-i",
      subPath,
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-map",
      "2:s:0",
      "-c:v",
      "mpeg4",
      "-c:a",
      "pcm_s16le",
      "-c:s",
      "srt",
      `-metadata:s:a:0`,
      `language=${options.audioLang}`,
      "-y",
      mkvPath,
    ]);
  } else {
    yield* tools.ffmpeg([
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=64x64:d=12:r=24",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=12",
      "-map",
      "0:v:0",
      "-map",
      "1:a:0",
      "-c:v",
      "mpeg4",
      "-c:a",
      "pcm_s16le",
      `-metadata:s:a:0`,
      `language=${options.audioLang}`,
      "-y",
      mkvPath,
    ]);
  }

  return mkvPath;
});

const setupHarness = Effect.fnUntraced(function* (options: {
  readonly audioLang: string;
  readonly withEmbeddedSub: boolean;
  readonly alignmentReply?: FakeAlignmentReply;
  readonly srtBody?: string;
}) {
  const nodeServices = yield* Layer.build(NodeServices.layer);
  const fs = Context.get(nodeServices, FileSystem.FileSystem);
  const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "subtitle-routes-e2e-" });
  const libraryDir = join(workDir, "library");
  const dataDir = join(workDir, "data");
  yield* fs.makeDirectory(libraryDir, { recursive: true });
  yield* fs.makeDirectory(dataDir, { recursive: true });

  let seenAlignmentRequests = 0;
  const alignmentWaiters: Array<{ readonly target: number; readonly resolve: () => void }> = [];

  const notifyAlignmentRequest = () => {
    seenAlignmentRequests += 1;

    for (let i = alignmentWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = alignmentWaiters[i];

      if (waiter !== undefined && seenAlignmentRequests >= waiter.target) {
        alignmentWaiters.splice(i, 1);
        waiter.resolve();
      }
    }
  };

  const waitForAlignmentRequests = (target: number) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          if (seenAlignmentRequests >= target) {
            resolve();

            return;
          }

          alignmentWaiters.push({ target, resolve });
        }),
    );

  const alignmentServer =
    options.alignmentReply === undefined
      ? null
      : yield* startFakeAlignmentServer(() => {
          notifyAlignmentRequest();

          return options.alignmentReply ?? { status: 500, body: "" };
        });

  const configLayer = testConfigLayer(
    alignmentServer === null
      ? {
          DATA_DIR: dataDir,
          LIBRARY_ROOTS: libraryDir,
          OPENSUBTITLES_API_KEY: "test-opensubtitles-key",
        }
      : {
          DATA_DIR: dataDir,
          LIBRARY_ROOTS: libraryDir,
          OPENSUBTITLES_API_KEY: "test-opensubtitles-key",
          ALIGNMENT_URL: alignmentServer.url,
        },
  );

  const toolsServices = yield* Layer.build(
    MediaTools.layer.pipe(Layer.provide(configLayer), Layer.provide(NodeServices.layer)),
  );

  const tools = Context.get(toolsServices, MediaTools.Service);

  const mkvPath = yield* makeMkvFixture(tools, fs, libraryDir, {
    audioLang: options.audioLang,
    withEmbeddedSub: options.withEmbeddedSub,
  });

  const hashOpt = yield* computeMovieHash(mkvPath).pipe(
    Effect.provideService(FileSystem.FileSystem, fs),
  );

  assert.isTrue(Option.isSome(hashOpt));
  const expectedHash = Option.getOrElse(hashOpt, () => "");

  const openSubtitles = yield* startFakeOpenSubtitles({
    expectedHash,
    srtBody: options.srtBody ?? DRIFTED_SRT,
  });

  const authCore = yield* FakeConvex.make;

  yield* authCore.reply(
    "core/auth/sessions:current",
    FakeConvex.Reply.Success({
      value: {
        userId: "editor-1",
        sessionId: "session-1",
        role: "admin",
        scopes: ["movies:edit"],
        device: null,
      },
    }),
  );

  const tracksByFileRef = yield* Ref.make<
    ReadonlyMap<string, ReadonlyArray<typeof SavedSubtitle.Type>>
  >(new Map());

  const serverCore = yield* makeFakeCore([
    reply(serverFunctions.subtitleTarget, ({ fileId }) =>
      Ref.get(tracksByFileRef).pipe(
        Effect.map((tracksByFile) => ({
          titleId: TITLE_ID,
          episodeId: null,
          name: "Test Movie",
          year: 2024,
          season: null,
          episode: null,
          tracks: [...(tracksByFile.get(fileId) ?? [])],
        })),
      ),
    ),
    reply(serverFunctions.changeSubtitle, ({ fileId, change }) =>
      Ref.modify(tracksByFileRef, (tracksByFile) => {
        const current = tracksByFile.get(fileId) ?? [];
        const nextMap = new Map(tracksByFile);

        if ("remove" in change) {
          nextMap.set(
            fileId,
            current.filter((t) => t.id !== change.remove),
          );

          return [null, nextMap];
        }

        nextMap.set(fileId, [...current, change]);

        return [change, nextMap];
      }),
    ),
  ]);

  const stat = yield* fs.stat(mkvPath);

  const fileResolverLayer = Layer.succeed(
    FileResolver.Service,
    FileResolver.Service.of({
      resolve: (fileId) =>
        Effect.succeed({
          fileId,
          path: mkvPath,
          sizeBytes: Number(stat.size),
          modifiedAtMs: 1,
          probe: {
            container: "mkv",
            formatName: "matroska,webm",
            durationSeconds: 12,
            startSeconds: 0,
            audio: [
              {
                index: 1,
                codec: "pcm_s16le",
                channels: 1,
                language: options.audioLang,
                default: true,
              },
            ],
            subtitles: options.withEmbeddedSub
              ? [
                  {
                    index: 2,
                    codec: "subrip",
                    kind: "text",
                    language: options.audioLang,
                    default: false,
                    forced: false,
                    hearingImpaired: false,
                  },
                ]
              : [],
            chapters: [],
          },
          subtitles: [],
        }),
    }),
  );

  const routesLayer = Layer.mergeAll(
    SubtitleRoutes.layerWith({ openSubtitlesBaseUrl: openSubtitles.url }),
    Hardening.layer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        CoreCallers.layer(authCore.url),
        serverCore.layer,
        fileResolverLayer,
        DiskCache.layer.pipe(Layer.provide(configLayer), Layer.provide(NodeServices.layer)),
        AlignmentProvider.layer.pipe(
          Layer.provide(MediaTools.layer),
          Layer.provide(configLayer),
          Layer.provide(NodeServices.layer),
        ),
        MediaTools.layer.pipe(Layer.provide(configLayer)),
        configLayer,
        NodeServices.layer,
      ),
    ),
  );

  const app = HttpRouter.toWebHandler(routesLayer, { disableLogger: true });

  yield* Effect.addFinalizer(() => Effect.promise(app.dispose));

  const callRoute = <S extends Schema.Top>(
    routePath: string,
    payload: Record<string, string | number | boolean>,
    schema: S,
  ) =>
    Effect.promise(async () => {
      const text = JSON.stringify(payload);

      const response = await app.handler(
        new Request(`https://lar.test${routePath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(text)),
            authorization: "Bearer editor-token",
          },
          body: text,
        }),
      );

      const jsonText = await response.text();

      return { status: response.status, jsonText };
    }).pipe(
      Effect.flatMap(({ status, jsonText }) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(jsonText).pipe(
          Effect.map((data) => ({ status, data })),
        ),
      ),
    );

  return {
    fs,
    dataDir,
    expectedHash,
    openSubtitles,
    alignmentServer,
    waitForAlignmentRequests,
    callRoute,
  };
});

describe.skipIf(!hasFfmpeg)("SubtitleRoutes end-to-end forced alignment", () => {
  it.effect(
    "ranks moviehash matches first, aligns downloads via real HTTP alignment server, supports reset/auto, and cleans up .raw.vtt on remove",
    () =>
      Effect.gen(function* () {
        const harness = yield* setupHarness({
          audioLang: "eng",
          withEmbeddedSub: false,
          alignmentReply: {
            status: 200,
            body: JSON.stringify({
              language: "en",
              words: [
                { word: "Welcome", start: 6.2, end: 6.5 },
                { word: "back", start: 6.55, end: 6.8 },
                { word: "to", start: 6.85, end: 6.95 },
                { word: "the", start: 7.0, end: 7.1 },
                { word: "station", start: 7.15, end: 7.6 },
                { word: "tonight", start: 7.65, end: 8.1 },
                { word: "Prepare", start: 9.2, end: 9.6 },
                { word: "the", start: 9.65, end: 9.75 },
                { word: "engines", start: 9.8, end: 10.2 },
                { word: "for", start: 10.25, end: 10.4 },
                { word: "departure", start: 10.45, end: 10.95 },
                { word: "now", start: 11.0, end: 11.3 },
              ],
            }),
          },
        });

        // 1. Search sends moviehash, accepts moviehash_match: null, and ranks hash match (202) first.
        const searchRes = yield* harness.callRoute(
          "/api/subtitles/search",
          { fileId: FILE_ID, language: "en" },
          Schema.Array(SubtitleMatch),
        );

        assert.strictEqual(searchRes.status, 200);
        assert.strictEqual(searchRes.data.length, 3);
        assert.strictEqual(searchRes.data[0]?.providerId, 202);
        assert.strictEqual(searchRes.data[0]?.moviehashMatch, true);
        assert.strictEqual(searchRes.data[1]?.providerId, 101);
        assert.strictEqual(searchRes.data[2]?.providerId, 150);
        assert.strictEqual(
          harness.openSubtitles.requests()[0]?.query["moviehash"],
          harness.expectedHash,
        );

        // 2. Downloading a non-hash release (101) auto-aligns via real HTTP alignment server.
        const genericDownload = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: FILE_ID, providerId: 101, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        assert.strictEqual(genericDownload.status, 200);
        const subId = genericDownload.data.id;
        const vttPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.vtt`);
        const rawPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.raw.vtt`);

        const rawCues = parseWebVtt(yield* harness.fs.readFileString(rawPath)).cues;
        const alignedCues = parseWebVtt(yield* harness.fs.readFileString(vttPath)).cues;

        assert.strictEqual(rawCues[0]?.startMs, 1000);
        assert.strictEqual(alignedCues[0]?.startMs, 6200);
        assert.strictEqual(alignedCues[1]?.startMs, 9200);
        assert.strictEqual(harness.alignmentServer?.requests().length, 1);

        // 3. Downloading an exact moviehash match (202) skips redundant download-time alignment
        // while still saving `.raw.vtt` so explicit `subtitles.align` works on demand.
        const hashDownload = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: FILE_ID, providerId: 202, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        assert.strictEqual(hashDownload.status, 200);
        assert.strictEqual(harness.alignmentServer?.requests().length, 1);
        const hashSubId = hashDownload.data.id;
        const hashVttPath = join(harness.dataDir, "downloaded-subtitles", `${hashSubId}.vtt`);
        const hashRawPath = join(harness.dataDir, "downloaded-subtitles", `${hashSubId}.raw.vtt`);
        assert.strictEqual(
          parseWebVtt(yield* harness.fs.readFileString(hashVttPath)).cues[0]?.startMs,
          1000,
        );
        assert.isTrue(yield* harness.fs.exists(hashRawPath));

        // 4. Reset restores pristine .raw.vtt.
        const resetRes = yield* harness.callRoute(
          "/api/subtitles/align",
          { fileId: FILE_ID, id: subId, mode: "reset" },
          mediaCommands["subtitles.align"].result,
        );

        assert.strictEqual(resetRes.status, 200);
        assert.strictEqual(resetRes.data.method, "reset");
        const afterReset = parseWebVtt(yield* harness.fs.readFileString(vttPath)).cues;
        assert.strictEqual(afterReset[0]?.startMs, 1000);

        // 5. Re-align with mode: "auto" locks cues back to 6200 ms.
        const alignRes = yield* harness.callRoute(
          "/api/subtitles/align",
          { fileId: FILE_ID, id: subId, mode: "auto" },
          mediaCommands["subtitles.align"].result,
        );

        assert.strictEqual(alignRes.status, 200);
        assert.strictEqual(alignRes.data.method, "word-alignment");
        assert.strictEqual(alignRes.data.alignedCues, 2);
        const afterAuto = parseWebVtt(yield* harness.fs.readFileString(vttPath)).cues;
        assert.strictEqual(afterAuto[0]?.startMs, 6200);

        // 6. Remove deletes both .vtt and .raw.vtt.
        const removeRes = yield* harness.callRoute(
          "/api/subtitles/remove",
          { fileId: FILE_ID, id: subId },
          mediaCommands["subtitles.remove"].result,
        );

        assert.strictEqual(removeRes.status, 200);
        assert.isFalse(yield* harness.fs.exists(vttPath));
        assert.isFalse(yield* harness.fs.exists(rawPath));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "falls back to embedded reference-track interval alignment when audio language differs from subtitle language",
    () =>
      Effect.gen(function* () {
        // French audio + embedded French reference track, downloading an English subtitle (+5 s drift).
        const harness = yield* setupHarness({
          audioLang: "fra",
          withEmbeddedSub: true,
          alignmentReply: {
            status: 200,
            body: JSON.stringify({ language: "fr", words: [] }),
          },
        });

        const downloadRes = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: FILE_ID, providerId: 202, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        assert.strictEqual(downloadRes.status, 200);
        // Should NOT call ASR server because audio (fr) != subtitle (en).
        assert.strictEqual(harness.alignmentServer?.requests().length, 0);

        const subId = downloadRes.data.id;

        const alignRes = yield* harness.callRoute(
          "/api/subtitles/align",
          { fileId: FILE_ID, id: subId, mode: "auto" },
          mediaCommands["subtitles.align"].result,
        );

        assert.strictEqual(alignRes.status, 200);
        assert.strictEqual(alignRes.data.method, "reference-track");
        assert.isTrue(Math.abs((alignRes.data.offsetMs ?? 0) - 5000) <= 50);

        const vttPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.vtt`);
        const cues = parseWebVtt(yield* harness.fs.readFileString(vttPath)).cues;
        assert.isTrue(Math.abs((cues[0]?.startMs ?? 0) - 6000) <= 50);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "preserves raw VTT cleanly when alignment server returns HTTP 500 and no reference track exists",
    () =>
      Effect.gen(function* () {
        const harness = yield* setupHarness({
          audioLang: "eng",
          withEmbeddedSub: false,
          alignmentReply: { status: 500, body: "upstream failure" },
        });

        const downloadRes = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: FILE_ID, providerId: 202, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        assert.strictEqual(downloadRes.status, 200);
        const subId = downloadRes.data.id;
        const vttPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.vtt`);
        const rawPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.raw.vtt`);
        assert.strictEqual(
          yield* harness.fs.readFileString(vttPath),
          yield* harness.fs.readFileString(rawPath),
        );
      }).pipe(Effect.scoped),
  );

  it.effect(
    "serializes concurrent subtitles.align and subtitles.remove so deleted .vtt files are never resurrected",
    () =>
      Effect.gen(function* () {
        const harness = yield* setupHarness({
          audioLang: "eng",
          withEmbeddedSub: false,
          alignmentReply: {
            status: 200,
            delayMs: 120,
            body: JSON.stringify({
              language: "en",
              words: [
                { word: "Welcome", start: 6.2, end: 6.5 },
                { word: "back", start: 6.55, end: 6.8 },
                { word: "to", start: 6.85, end: 6.95 },
                { word: "the", start: 7.0, end: 7.1 },
                { word: "station", start: 7.15, end: 7.6 },
                { word: "tonight", start: 7.65, end: 8.1 },
                { word: "Prepare", start: 9.2, end: 9.6 },
                { word: "the", start: 9.65, end: 9.75 },
                { word: "engines", start: 9.8, end: 10.2 },
                { word: "for", start: 10.25, end: 10.4 },
                { word: "departure", start: 10.45, end: 10.95 },
                { word: "now", start: 11.0, end: 11.3 },
              ],
            }),
          },
        });

        // Download exact hash match (202) quickly without triggering alignment yet.
        const downloadRes = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: FILE_ID, providerId: 202, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        assert.strictEqual(downloadRes.status, 200);
        const subId = downloadRes.data.id;
        const vttPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.vtt`);
        const rawPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.raw.vtt`);
        assert.isTrue(yield* harness.fs.exists(vttPath));

        // Fire slow align and remove concurrently: remove must leave zero orphan files on disk.
        const [, removeRes] = yield* Effect.all(
          [
            harness
              .callRoute(
                "/api/subtitles/align",
                { fileId: FILE_ID, id: subId, mode: "auto" },
                Schema.Unknown,
              )
              .pipe(Effect.option),
            harness.callRoute(
              "/api/subtitles/remove",
              { fileId: FILE_ID, id: subId },
              mediaCommands["subtitles.remove"].result,
            ),
          ],
          { concurrency: "unbounded" },
        );

        assert.strictEqual(removeRes.status, 200);
        assert.isFalse(yield* harness.fs.exists(vttPath));
        assert.isFalse(yield* harness.fs.exists(rawPath));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "does not block unrelated subtitles.remove during a slow align while returning 404 with zero orphans on same-track align + remove",
    () =>
      Effect.gen(function* () {
        const fileA = MediaFileId.make("file-A");
        const fileB = MediaFileId.make("file-B");

        const harness = yield* setupHarness({
          audioLang: "eng",
          withEmbeddedSub: false,
          alignmentReply: {
            status: 200,
            delayMs: 800,
            body: JSON.stringify({
              language: "en",
              words: [
                { word: "Welcome", start: 6.2, end: 6.5 },
                { word: "back", start: 6.55, end: 6.8 },
                { word: "to", start: 6.85, end: 6.95 },
                { word: "the", start: 7.0, end: 7.1 },
                { word: "station", start: 7.15, end: 7.6 },
                { word: "tonight", start: 7.65, end: 8.1 },
                { word: "Prepare", start: 9.2, end: 9.6 },
                { word: "the", start: 9.65, end: 9.75 },
                { word: "engines", start: 9.8, end: 10.2 },
                { word: "for", start: 10.25, end: 10.4 },
                { word: "departure", start: 10.45, end: 10.95 },
                { word: "now", start: 11.0, end: 11.3 },
              ],
            }),
          },
        });

        const downloadA = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: fileA, providerId: 202, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        const downloadB = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: fileB, providerId: 202, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        assert.strictEqual(downloadA.status, 200);
        assert.strictEqual(downloadB.status, 200);

        const subA = downloadA.data.id;
        const subB = downloadB.data.id;
        const vttB = join(harness.dataDir, "downloaded-subtitles", `${subB}.vtt`);
        const rawB = join(harness.dataDir, "downloaded-subtitles", `${subB}.raw.vtt`);

        // 1. Start a slow 800 ms align on file-A and wait until the HTTP alignment call is in flight.
        const alignAFiber = yield* Effect.forkChild(
          harness.callRoute(
            "/api/subtitles/align",
            { fileId: fileA, id: subA, mode: "auto" },
            mediaCommands["subtitles.align"].result,
          ),
        );

        yield* harness.waitForAlignmentRequests(1);

        // Removing an unrelated subtitle on file-B must complete well under 200 ms without waiting.
        const removeStarted = performance.now();

        const removeBRes = yield* harness.callRoute(
          "/api/subtitles/remove",
          { fileId: fileB, id: subB },
          mediaCommands["subtitles.remove"].result,
        );

        const removeBElapsedMs = performance.now() - removeStarted;

        assert.strictEqual(removeBRes.status, 200);
        assert.isBelow(removeBElapsedMs, 200);
        assert.isFalse(yield* harness.fs.exists(vttB));
        assert.isFalse(yield* harness.fs.exists(rawB));

        const alignARes = yield* Fiber.join(alignAFiber);
        assert.strictEqual(alignARes.status, 200);
        assert.strictEqual(alignARes.data.method, "word-alignment");

        // 2. Same-track align + remove while alignment is in flight must return 404 with zero orphans.
        const vttA = join(harness.dataDir, "downloaded-subtitles", `${subA}.vtt`);
        const rawA = join(harness.dataDir, "downloaded-subtitles", `${subA}.raw.vtt`);

        const secondAlignFiber = yield* Effect.forkChild(
          harness.callRoute(
            "/api/subtitles/align",
            { fileId: fileA, id: subA, mode: "auto" },
            Schema.Unknown,
          ),
        );

        yield* harness.waitForAlignmentRequests(2);

        const removeARes = yield* harness.callRoute(
          "/api/subtitles/remove",
          { fileId: fileA, id: subA },
          mediaCommands["subtitles.remove"].result,
        );

        const secondAlignRes = yield* Fiber.join(secondAlignFiber);

        assert.strictEqual(removeARes.status, 200);
        assert.strictEqual(secondAlignRes.status, 404);
        assert.isFalse(yield* harness.fs.exists(vttA));
        assert.isFalse(yield* harness.fs.exists(rawA));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "reports paired median offsetMs (-30000) when leading pre-roll cues are dropped during word alignment",
    () =>
      Effect.gen(function* () {
        const prerollBlocks: Array<string> = [];

        for (let i = 0; i < 10; i += 1) {
          const sec = String(i).padStart(2, "0");
          prerollBlocks.push(
            `${String(i + 1)}\n00:00:${sec},000 --> 00:00:${sec},800\n[music ${String(i)}]\n`,
          );
        }

        prerollBlocks.push("11\n00:00:31,000 --> 00:00:32,000\nFirst spoken line today\n");
        prerollBlocks.push("12\n00:00:34,000 --> 00:00:35,000\nSecond spoken line now\n");

        const harness = yield* setupHarness({
          audioLang: "eng",
          withEmbeddedSub: false,
          srtBody: prerollBlocks.join("\n"),
          alignmentReply: {
            status: 200,
            body: JSON.stringify({
              language: "en",
              words: [
                { word: "First", start: 1.0, end: 1.2 },
                { word: "spoken", start: 1.25, end: 1.5 },
                { word: "line", start: 1.55, end: 1.75 },
                { word: "today", start: 1.8, end: 2.0 },
                { word: "Second", start: 4.0, end: 4.2 },
                { word: "spoken", start: 4.25, end: 4.5 },
                { word: "line", start: 4.55, end: 4.75 },
                { word: "now", start: 4.8, end: 5.0 },
              ],
            }),
          },
        });

        const downloadRes = yield* harness.callRoute(
          "/api/subtitles/download",
          { fileId: FILE_ID, providerId: 202, language: "en" },
          mediaCommands["subtitles.download"].result,
        );

        assert.strictEqual(downloadRes.status, 200);
        const subId = downloadRes.data.id;

        const alignRes = yield* harness.callRoute(
          "/api/subtitles/align",
          { fileId: FILE_ID, id: subId, mode: "auto" },
          mediaCommands["subtitles.align"].result,
        );

        assert.strictEqual(alignRes.status, 200);
        assert.strictEqual(alignRes.data.method, "word-alignment");
        assert.strictEqual(alignRes.data.offsetMs, -30_000);
        assert.strictEqual(alignRes.data.alignedCues, 2);
        assert.strictEqual(alignRes.data.totalCues, 12);

        const vttPath = join(harness.dataDir, "downloaded-subtitles", `${subId}.vtt`);
        const alignedCues = parseWebVtt(yield* harness.fs.readFileString(vttPath)).cues;
        assert.strictEqual(alignedCues.length, 2);
        assert.strictEqual(alignedCues[0]?.startMs, 1000);
        assert.strictEqual(alignedCues[1]?.startMs, 4000);
      }).pipe(Effect.scoped),
  );
});
