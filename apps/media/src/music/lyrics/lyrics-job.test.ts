import { Buffer } from "node:buffer";
import { join } from "node:path";

import { NodeServices } from "@effect/platform-node";
import { TrackId } from "@lar-media/contracts/ids";
import { LyricBody } from "@lar-media/contracts/models/music";
import { Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import type { LyricsQuery, LyricsTry } from "@lar-media/contracts/server-functions";
import { describe, expect, it } from "vitest";
import { Context, Duration, Effect, FileSystem, Layer, Option, Path, Ref, Schema } from "effect";

import * as AlignmentProvider from "../../alignment/provider.ts";
import {
  type FakeAlignmentReply,
  startFakeAlignmentServer,
} from "../../alignment/testing/fake-alignment-server.ts";
import { Settled } from "../../core/core-jobs.ts";
import * as CoreSession from "../../core/core-session.ts";
import * as MediaConfig from "../../media-config.ts";
import * as MediaTools from "../../media/media-tools.ts";
import { makeFakeCore, reply } from "../../testing/fake-core.ts";
import { ffmpegAvailable } from "../../testing/fixture-library.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import { LAR_TEST_TIMEOUT, runScoped } from "../testing/music-fixtures.ts";
import { USER_AGENT } from "../provider-http.ts";
import * as TrackSources from "../track-sources.ts";
import * as LrclibClient from "./lrclib-client.ts";
import * as LyricsJob from "./lyrics-job.ts";
import { catalogAnswer } from "./testing/lrclib-catalog.ts";
import { type FakeLrclibHandler, catalog, fakeLrclib, json } from "./testing/fake-lrclib.ts";

const hasFfmpeg = await ffmpegAvailable();

const LEASE = Schema.decodeSync(Lease)({ jobId: "job-1", attempt: 1 });

const TRACK = Schema.decodeSync(TrackId)("track-1");

/** A title the stand-in catalog answers with `answer`. */
const titled = (answer: ReturnType<typeof catalogAnswer>): string => {
  for (let n = 0; ; n += 1) {
    const title = `Song ${n}`;

    if (catalogAnswer(title) === answer) return title;
  }
};

const query = (title: string): LyricsQuery => ({
  artist: "Artist",
  title,
  album: "Album",
  durationS: 200,
});

type Next = "ask" | "off" | "stale";

/**
 * Runs one `music.lyrics` job for `title` against a stand-in LRCLIB answering through `handler`,
 * with the core answering each `proceed` through `next`, and answers what the job sent to
 * `settle`, how many times it asked to proceed, and what its run returned.
 */
const runJob = (
  title: string,
  handler: FakeLrclibHandler = catalog,
  next: () => Next = () => "ask",
) =>
  Effect.gen(function* () {
    const lrclib = yield* fakeLrclib(handler);
    const settled = yield* Ref.make<ReadonlyArray<LyricsTry>>([]);
    const proceeds = yield* Ref.make(0);

    const core = yield* makeFakeCore([
      reply(serverFunctions.musicLyricsProceed, () =>
        Ref.update(proceeds, (count) => count + 1).pipe(
          Effect.andThen(Effect.sync(next)),
          Effect.map((step) => ({ outcome: "held" as const, value: { next: step } })),
        ),
      ),
      reply(serverFunctions.musicLyricsSettle, ({ result }) =>
        Ref.update(settled, (seen) => [...seen, result]).pipe(
          Effect.as({ outcome: "held" as const, value: { saved: "found" as const } }),
        ),
      ),
      reply(serverFunctions.resolveTrack, () => Effect.succeed(null)),
    ]);

    const client = yield* LrclibClient.make({
      baseUrl: lrclib.url,
      userAgent: USER_AGENT,
      gap: Duration.millis(10),
      timeout: Duration.seconds(2),
      failurePause: Duration.millis(100),
      maxFailurePause: Duration.seconds(30),
      maxBodyBytes: 256 * 1024,
    });

    const baseLayer = Layer.mergeAll(
      core.layer,
      TrackSources.layer.pipe(Layer.provide(core.layer)),
      AlignmentProvider.layerDisabled,
      testConfigLayer({}),
      NodeServices.layer,
    );

    const services = yield* Layer.build(baseLayer);

    const job = yield* LyricsJob.handler.pipe(
      Effect.provideService(CoreSession.Service, Context.get(services, CoreSession.Service)),
      Effect.provideService(LrclibClient.LrclibClient, client),
      Effect.provideService(
        AlignmentProvider.Service,
        Context.get(services, AlignmentProvider.Service),
      ),
      Effect.provideService(TrackSources.Service, Context.get(services, TrackSources.Service)),
      Effect.provideService(MediaConfig.Service, Context.get(services, MediaConfig.Service)),
      Effect.provideService(FileSystem.FileSystem, Context.get(services, FileSystem.FileSystem)),
      Effect.provideService(Path.Path, Context.get(services, Path.Path)),
    );

    const attempt = job.run(
      {
        lease: LEASE,
        payload: {
          kind: "music.lyrics",
          trackId: TRACK,
          revision: "r1",
          query: query(title),
        },
      },
      () => Effect.void,
    );

    return {
      ran: yield* attempt.pipe(Effect.catchTag("JobFailed", Effect.succeed)),
      settled: yield* Ref.get(settled),
      proceeds: yield* Ref.get(proceeds),
      requests: lrclib.requests(),
    };
  });

const runAlignedJob = (options: {
  readonly lrclibBody: Record<string, string | number | boolean | null>;
  readonly alignmentReply: FakeAlignmentReply;
  readonly requestTimeout?: Duration.Duration;
}) =>
  Effect.gen(function* () {
    const node = yield* Layer.build(NodeServices.layer);
    const fs = Context.get(node, FileSystem.FileSystem);
    const pathSvc = Context.get(node, Path.Path);
    const workDir = yield* fs.makeTempDirectoryScoped({ prefix: "lyrics-align-e2e-" });
    const libraryDir = join(workDir, "music");
    yield* fs.makeDirectory(libraryDir, { recursive: true });

    const alignServer = yield* startFakeAlignmentServer(() => options.alignmentReply);

    const configLayer = testConfigLayer({
      LIBRARY_ROOTS: libraryDir,
      ALIGNMENT_URL: alignServer.url,
    });

    const env = yield* Layer.build(
      Layer.mergeAll(
        MediaTools.layer.pipe(Layer.provide(configLayer)),
        configLayer,
        NodeServices.layer,
      ),
    );

    const tools = Context.get(env, MediaTools.Service);
    const config = Context.get(env, MediaConfig.Service);
    const trackPath = join(libraryDir, "song.wav");

    yield* tools.ffmpeg([
      "-hide_banner",
      "-nostdin",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-y",
      trackPath,
    ]);

    const stat = yield* fs.stat(trackPath);

    const alignmentProvider = yield* AlignmentProvider.make({
      baseUrl: Option.some(alignServer.url),
      apiKey: Option.none(),
      model: Option.none(),
      requestTimeout: options.requestTimeout,
    }).pipe(
      Effect.provideService(MediaTools.Service, tools),
      Effect.provideService(MediaConfig.Service, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, pathSvc),
    );

    const lrclib = yield* fakeLrclib(() => json(200, options.lrclibBody));
    const settled = yield* Ref.make<ReadonlyArray<LyricsTry>>([]);

    const core = yield* makeFakeCore([
      reply(serverFunctions.musicLyricsProceed, () =>
        Effect.succeed({ outcome: "held" as const, value: { next: "ask" as const } }),
      ),
      reply(serverFunctions.musicLyricsSettle, ({ result }) =>
        Ref.update(settled, (seen) => [...seen, result]).pipe(
          Effect.as({ outcome: "held" as const, value: { saved: "found" as const } }),
        ),
      ),
      reply(serverFunctions.resolveTrack, () =>
        Effect.succeed({
          trackId: TRACK,
          libraryId: "lib-1",
          path: trackPath,
          roots: [libraryDir],
          size: Number(stat.size),
          mtimeMs: 1,
          codec: "wav",
        }),
      ),
    ]);

    const client = yield* LrclibClient.make({
      baseUrl: lrclib.url,
      userAgent: USER_AGENT,
      gap: Duration.millis(10),
      timeout: Duration.seconds(2),
      failurePause: Duration.millis(100),
      maxFailurePause: Duration.seconds(30),
      maxBodyBytes: 256 * 1024,
    });

    const coreServices = yield* Layer.build(
      Layer.mergeAll(core.layer, TrackSources.layer.pipe(Layer.provide(core.layer))),
    );

    const job = yield* LyricsJob.handler.pipe(
      Effect.provideService(CoreSession.Service, Context.get(coreServices, CoreSession.Service)),
      Effect.provideService(TrackSources.Service, Context.get(coreServices, TrackSources.Service)),
      Effect.provideService(LrclibClient.LrclibClient, client),
      Effect.provideService(AlignmentProvider.Service, alignmentProvider),
      Effect.provideService(MediaConfig.Service, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, pathSvc),
    );

    const ran = yield* job
      .run(
        {
          lease: LEASE,
          payload: {
            kind: "music.lyrics",
            trackId: TRACK,
            revision: "r1",
            query: query("Aligned Song"),
          },
        },
        () => Effect.void,
      )
      .pipe(Effect.catchTag("JobFailed", Effect.succeed));

    return {
      ran,
      settled: yield* Ref.get(settled),
      alignRequests: alignServer.requests(),
    };
  });

describe("LyricsJob", { timeout: LAR_TEST_TIMEOUT }, () => {
  it("settles synced lyrics LRCLIB found, asking with the song's tags and the User-Agent", () =>
    runScoped(
      Effect.gen(function* () {
        const title = titled("synced");
        const { ran, settled, requests } = yield* runJob(title);

        expect(ran).toBeInstanceOf(Settled);
        expect(settled).toMatchObject([
          {
            outcome: "answered",
            answer: {
              status: "found",
              sets: [
                {
                  kind: "main",
                  origin: { _tag: "Lrclib" },
                  body: {
                    _tag: "Synced",
                    lines: [
                      { text: `${title}, line one`, startMs: 1000 },
                      { text: `${title}, line two`, startMs: 5500 },
                      { text: `${title}, end`, startMs: 10_250 },
                    ],
                  },
                },
              ],
            },
          },
        ]);
        expect(requests).toMatchObject([
          {
            path: "/api/get",
            params: {
              track_name: title,
              artist_name: "Artist",
              album_name: "Album",
              duration: "200",
            },
            userAgent: USER_AGENT,
          },
        ]);
      }),
    ));

  it("settles a miss after LRCLIB's get and search both find nothing", () =>
    runScoped(
      Effect.gen(function* () {
        const { settled, requests, proceeds } = yield* runJob(titled("miss"));

        expect(settled).toEqual([{ outcome: "answered", answer: { status: "miss" } }]);
        expect(requests.map((request) => request.path)).toEqual(["/api/get", "/api/search"]);
        expect(proceeds).toBe(2);
      }),
    ));

  it("sends no search once lookups are turned off after its get", () =>
    runScoped(
      Effect.gen(function* () {
        let remote = true;

        const { ran, settled, requests, proceeds } = yield* runJob(
          titled("miss"),
          (request) => {
            // An admin turns lookups off while LRCLIB answers the get.
            if (request.path === "/api/get") remote = false;

            return catalog(request);
          },
          () => (remote ? "ask" : "off"),
        );

        expect(requests.map((request) => request.path)).toEqual(["/api/get"]);
        expect(proceeds).toBe(2);
        expect(settled).toEqual([]);
        expect(ran).toEqual(new Settled({ outcome: "off" }));
      }),
    ));

  it("sends nothing for a song deleted or retagged since its lookup was claimed", () =>
    runScoped(
      Effect.gen(function* () {
        const { ran, settled, requests } = yield* runJob(titled("synced"), catalog, () => "stale");

        expect(requests).toEqual([]);
        expect(settled).toEqual([]);
        expect(ran).toEqual(new Settled({ outcome: "stale" }));
      }),
    ));

  it("settles an instrumental answer, and plain lyrics as found", () =>
    runScoped(
      Effect.gen(function* () {
        const instrumental = yield* runJob(titled("instrumental"));
        const plain = yield* runJob(titled("plain"));

        expect(instrumental.settled).toMatchObject([
          { outcome: "answered", answer: { status: "instrumental" } },
        ]);
        expect(plain.settled).toMatchObject([
          {
            outcome: "answered",
            answer: { status: "found", sets: [{ body: { _tag: "Plain" } }] },
          },
        ]);
      }),
    ));

  it.each(["/api/get", "/api/search"])(
    "ends a 400 from %s without retrying or storing a miss",
    (path) =>
      runScoped(
        Effect.gen(function* () {
          const { ran, settled, requests } = yield* runJob(titled("miss"), (request) =>
            request.path === path ? { status: 400, body: "bad request" } : catalog(request),
          );

          expect(ran).toMatchObject({
            _tag: "JobFailed",
            retry: false,
            message: `LRCLIB rejected ${path} (HTTP 400)`,
          });
          expect(settled).toEqual([]);
          expect(requests.map((request) => request.path)).toEqual(
            path === "/api/get" ? [path] : ["/api/get", path],
          );
        }),
      ),
  );

  it("settles LRCLIB's 429 as unavailable for its Retry-After, which pauses every lookup", () =>
    runScoped(
      Effect.gen(function* () {
        const { settled } = yield* runJob(titled("synced"), () =>
          json(429, { message: "slow down" }, { "retry-after": "7" }),
        );

        expect(settled).toMatchObject([{ outcome: "unavailable", pauseMs: 7000 }]);
      }),
    ));

  it("settles a record it cannot read as a failed try", () =>
    runScoped(
      Effect.gen(function* () {
        const { settled } = yield* runJob(titled("synced"), () =>
          json(200, { id: 1, instrumental: false, plainLyrics: 7, syncedLyrics: null }),
        );

        expect(settled).toMatchObject([{ outcome: "failed" }]);
      }),
    ));

  it.skipIf(!hasFfmpeg)(
    "promotes plain-only LRCLIB lyrics to word-synced LyricBody.Synced with LyricWord[] via AlignmentProvider",
    () =>
      runScoped(
        Effect.gen(function* () {
          const { ran, settled, alignRequests } = yield* runAlignedJob({
            lrclibBody: {
              id: 77,
              instrumental: false,
              plainLyrics: "Silver moon above the bay\nShadows dancing far away",
              syncedLyrics: null,
            },
            alignmentReply: {
              status: 200,
              body: JSON.stringify({
                language: "en",
                words: [
                  { word: "Silver", start: 4.0, end: 4.4 },
                  { word: "moon", start: 4.5, end: 4.9 },
                  { word: "above", start: 5.0, end: 5.4 },
                  { word: "the", start: 5.45, end: 5.6 },
                  { word: "bay", start: 5.7, end: 6.2 },
                  { word: "Shadows", start: 8.0, end: 8.5 },
                  { word: "dancing", start: 8.6, end: 9.1 },
                  { word: "far", start: 9.2, end: 9.5 },
                  { word: "away", start: 9.6, end: 10.2 },
                ],
              }),
            },
          });

          expect(ran).toBeInstanceOf(Settled);
          expect(alignRequests).toHaveLength(1);
          const first = settled[0];
          expect(first?.outcome).toBe("answered");

          if (first?.outcome !== "answered" || first.answer.status !== "found") return;
          const body = first.answer.sets[0].body;
          expect(LyricBody.guards.Synced(body)).toBe(true);

          if (!LyricBody.guards.Synced(body)) return;
          expect(body.lines).toHaveLength(2);
          expect(body.lines[0].startMs).toBe(4000);
          expect(body.lines[0].words?.map((w) => w.text).join("")).toBe(
            "Silver moon above the bay",
          );
          expect(body.lines[1]?.startMs).toBe(8000);
          expect(body.lines[1]?.words?.map((w) => w.text).join("")).toBe(
            "Shadows dancing far away",
          );
        }),
      ),
  );

  it.skipIf(!hasFfmpeg)(
    "falls back gracefully to unmodified LRCLIB lyrics on alignment HTTP 500 or timeout",
    () =>
      runScoped(
        Effect.gen(function* () {
          const on500 = yield* runAlignedJob({
            lrclibBody: {
              id: 88,
              instrumental: false,
              plainLyrics: "Unmodified plain line one\nUnmodified plain line two",
              syncedLyrics: null,
            },
            alignmentReply: { status: 500, body: "server error" },
          });

          expect(on500.ran).toBeInstanceOf(Settled);
          expect(on500.settled).toMatchObject([
            {
              outcome: "answered",
              answer: {
                status: "found",
                sets: [{ body: { _tag: "Plain" } }],
              },
            },
          ]);

          const onTimeout = yield* runAlignedJob({
            lrclibBody: {
              id: 89,
              instrumental: false,
              plainLyrics: "Timeout fallback line one\nTimeout fallback line two",
              syncedLyrics: null,
            },
            alignmentReply: { status: 200, body: JSON.stringify({ words: [] }), delayMs: 2000 },
            requestTimeout: Duration.millis(200),
          });

          expect(onTimeout.ran).toBeInstanceOf(Settled);
          expect(onTimeout.settled).toMatchObject([
            {
              outcome: "answered",
              answer: {
                status: "found",
                sets: [{ body: { _tag: "Plain" } }],
              },
            },
          ]);
        }),
      ),
  );

  it.skipIf(!hasFfmpeg)(
    "downgrades 800-line / 8,000-word aligned lyrics to line-synced so Convex DOCUMENT_BYTES.lrclibLyrics never overflows into miss",
    () =>
      runScoped(
        Effect.gen(function* () {
          const lineCount = 800;
          const plainLines: Array<string> = [];

          const words: Array<{
            readonly word: string;
            readonly start: number;
            readonly end: number;
          }> = [];

          for (let i = 0; i < lineCount; i += 1) {
            const tokens = Array.from({ length: 10 }, (_, j) => `line${String(i)}w${String(j)}`);
            plainLines.push(tokens.join(" "));
            const baseSec = i * 0.22 + 1;

            for (let j = 0; j < tokens.length; j += 1) {
              words.push({
                word: tokens[j] ?? "",
                start: baseSec + j * 0.02,
                end: baseSec + j * 0.02 + 0.015,
              });
            }
          }

          const { ran, settled } = yield* runAlignedJob({
            lrclibBody: {
              id: 99,
              instrumental: false,
              plainLyrics: plainLines.join("\n"),
              syncedLyrics: null,
            },
            alignmentReply: {
              status: 200,
              body: JSON.stringify({ language: "en", words }),
            },
          });

          expect(ran).toBeInstanceOf(Settled);
          const first = settled[0];
          expect(first?.outcome).toBe("answered");

          if (first?.outcome !== "answered") return;
          expect(first.answer.status).toBe("found");

          if (first.answer.status !== "found") return;
          const serializedBytes = Buffer.byteLength(JSON.stringify(first.answer.sets));
          expect(serializedBytes).toBeLessThanOrEqual(420 * 1024);

          const body = first.answer.sets[0].body;
          expect(LyricBody.guards.Synced(body)).toBe(true);

          if (!LyricBody.guards.Synced(body)) return;
          expect(body.lines).toHaveLength(lineCount);
          expect(body.lines.every((line) => line.words === null)).toBe(true);
          expect(body.lines[0].startMs).toBe(1000);
        }),
      ),
  );
});
