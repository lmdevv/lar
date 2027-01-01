import { NodeServices } from "@effect/platform-node";
import { TrackId } from "@lar-media/contracts/ids";
import { LyricBody } from "@lar-media/contracts/models/music";
import { Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import type { LyricsQuery, LyricsTry } from "@lar-media/contracts/server-functions";
import { describe, expect, it } from "vitest";
import { Context, Duration, Effect, FileSystem, Layer, Path, Ref, Schema } from "effect";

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
    ]);

    const client = yield* LrclibClient.make({
      baseUrl: lrclib.url,
      userAgent: USER_AGENT,
      gap: Duration.millis(10),
      timeout: Duration.seconds(2),
      failurePause: Duration.millis(100),
      maxFailurePause: Duration.seconds(30),
      maxBodyBytes: 64 * 1024,
    });

    const services = yield* Layer.build(core.layer);

    const job = yield* LyricsJob.handler.pipe(
      Effect.provideService(CoreSession.Service, Context.get(services, CoreSession.Service)),
      Effect.provideService(LrclibClient.LrclibClient, client),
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
    "aligns shifted LRCLIB synced lyrics against local track audio before settling",
    () =>
      runScoped(
        Effect.gen(function* () {
          const vocalSchedule = [
            { startMs: 4000, endMs: 6000 },
            { startMs: 8400, endMs: 10_500 },
            { startMs: 14_000, endMs: 16_000 },
            { startMs: 18_500, endMs: 21_000 },
            { startMs: 24_800, endMs: 27_000 },
            { startMs: 30_600, endMs: 33_000 },
          ] as const;

          const shiftedLrc = vocalSchedule
            .map((cue, index) => {
              const ms = cue.startMs - 2200;
              const minutes = Math.floor(ms / 60_000);
              const seconds = Math.floor((ms % 60_000) / 1000);
              const centis = Math.floor((ms % 1000) / 10);

              return `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(centis).padStart(2, "0")}] Vocal line ${String(index + 1)}`;
            })
            .join("\n");

          const nodeCtx = yield* Layer.build(NodeServices.layer);
          const fs = Context.get(nodeCtx, FileSystem.FileSystem);
          const path = Context.get(nodeCtx, Path.Path);
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "media-lyrics-job-sync-" });
          const musicRoot = path.join(dir, "music");
          const wavPath = path.join(musicRoot, "song.wav");

          yield* fs.makeDirectory(musicRoot, { recursive: true });

          // Write a 36 s mono 16 kHz WAV with vocal-band bursts matching `vocalSchedule`.
          const sampleRate = 16_000;
          const numSamples = 36 * sampleRate;
          const dataBytes = numSamples * 2;
          const wav = new Uint8Array(44 + dataBytes);
          const view = new DataView(wav.buffer);

          const ascii = (offset: number, value: string): void => {
            for (let i = 0; i < value.length; i += 1) wav[offset + i] = value.charCodeAt(i);
          };

          ascii(0, "RIFF");
          view.setUint32(4, 36 + dataBytes, true);
          ascii(8, "WAVE");
          ascii(12, "fmt ");
          view.setUint32(16, 16, true);
          view.setUint16(20, 1, true);
          view.setUint16(22, 1, true);
          view.setUint32(24, sampleRate, true);
          view.setUint32(28, sampleRate * 2, true);
          view.setUint16(32, 2, true);
          view.setUint16(34, 16, true);
          ascii(36, "data");
          view.setUint32(40, dataBytes, true);

          for (const cue of vocalSchedule) {
            const start = Math.floor((cue.startMs / 1000) * sampleRate);
            const end = Math.ceil((cue.endMs / 1000) * sampleRate);

            for (let i = start; i < end && i < numSamples; i += 1) {
              const t = i / sampleRate;

              const s =
                0.4 * Math.sin(2 * Math.PI * 520 * t) + 0.25 * Math.sin(2 * Math.PI * 1100 * t);

              view.setInt16(44 + i * 2, Math.round(s * 32_767), true);
            }
          }

          yield* fs.writeFile(wavPath, wav);

          const lrclib = yield* fakeLrclib(() =>
            json(200, {
              id: 501,
              instrumental: false,
              plainLyrics: null,
              syncedLyrics: shiftedLrc,
            }),
          );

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
          ]);

          const client = yield* LrclibClient.make({
            baseUrl: lrclib.url,
            userAgent: USER_AGENT,
            gap: Duration.millis(10),
            timeout: Duration.seconds(2),
            failurePause: Duration.millis(100),
            maxFailurePause: Duration.seconds(30),
            maxBodyBytes: 64 * 1024,
          });

          const configLayer = testConfigLayer({
            DATA_DIR: path.join(dir, "data"),
            LIBRARY_ROOTS: musicRoot,
          });

          const mediaCtx = yield* Layer.build(
            MediaTools.layer.pipe(
              Layer.provideMerge(configLayer),
              Layer.provide(NodeServices.layer),
            ),
          );

          const coreCtx = yield* Layer.build(core.layer);

          const trackSources = TrackSources.Service.of({
            resolve: () =>
              Effect.succeedSome({
                trackId: TRACK,
                libraryId: "lib-1",
                path: wavPath,
                roots: [musicRoot],
                size: wav.byteLength,
                mtimeMs: 1,
                codec: "wav",
              }),
            forget: () => Effect.void,
          });

          const job = yield* LyricsJob.handler.pipe(
            Effect.provideService(CoreSession.Service, Context.get(coreCtx, CoreSession.Service)),
            Effect.provideService(LrclibClient.LrclibClient, client),
            Effect.provideService(TrackSources.Service, trackSources),
            Effect.provideService(MediaTools.Service, Context.get(mediaCtx, MediaTools.Service)),
            Effect.provideService(MediaConfig.Service, Context.get(mediaCtx, MediaConfig.Service)),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          );

          const ran = yield* job
            .run(
              {
                lease: LEASE,
                payload: {
                  kind: "music.lyrics",
                  trackId: TRACK,
                  revision: "r1",
                  query: query("Shifted Track"),
                },
              },
              () => Effect.void,
            )
            .pipe(Effect.catchTag("JobFailed", Effect.succeed));

          expect(ran).toBeInstanceOf(Settled);
          const results = yield* Ref.get(settled);
          const first = results[0];

          expect(first?.outcome).toBe("answered");

          if (first?.outcome === "answered" && first.answer.status === "found") {
            const body = first.answer.sets[0].body;

            expect(LyricBody.guards.Synced(body)).toBe(true);

            if (LyricBody.guards.Synced(body)) {
              expect(Math.abs(body.lines[0].startMs - 4000)).toBeLessThanOrEqual(150);
              expect(Math.abs((body.lines[5]?.startMs ?? 0) - 30_600)).toBeLessThanOrEqual(150);
            }
          }
        }),
      ),
  );
});
