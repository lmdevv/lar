import { TrackId } from "@lar-media/contracts/ids";
import { Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import type { LyricsQuery, LyricsTry } from "@lar-media/contracts/server-functions";
import { NodeServices } from "@effect/platform-node";
import { describe, expect, it } from "vitest";
import { Duration, Effect, Layer, Option, Ref, Schema } from "effect";

import { Settled } from "../../core/core-jobs.ts";
import { makeFakeCore, reply } from "../../testing/fake-core.ts";
import { ffmpegAvailable } from "../../testing/fixture-library.ts";
import { conversation, writeSpokenWav } from "../../testing/spoken-audio.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import * as MediaTools from "../../media/media-tools.ts";
import { LAR_TEST_TIMEOUT, runScoped, temporaryDirectory } from "../testing/music-fixtures.ts";
import * as TrackSources from "../track-sources.ts";
import { USER_AGENT } from "../provider-http.ts";
import * as LrclibClient from "./lrclib-client.ts";
import * as LyricsJob from "./lyrics-job.ts";
import { catalogAnswer } from "./testing/lrclib-catalog.ts";
import { type FakeLrclibHandler, catalog, fakeLrclib, json } from "./testing/fake-lrclib.ts";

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

const hasFfmpeg = await ffmpegAvailable();

/** A song on disk: the folder its library has, and its file in it. */
interface Song {
  readonly root: string;
  readonly path: string;
}

/** The one track the job looks up, or none when the catalog lists no file for it. */
const sourcesOf = (song: Song | undefined) =>
  TrackSources.Service.of({
    resolve: () =>
      Effect.succeed(
        Option.fromUndefinedOr(song).pipe(
          Option.map(({ root, path }) => ({
            trackId: TRACK,
            libraryId: "library",
            path,
            roots: [root],
            size: 1,
            mtimeMs: 1,
            codec: "pcm",
          })),
        ),
      ),
    forget: () => Effect.void,
  });

/**
 * Runs one `music.lyrics` job for `title` against a stand-in LRCLIB answering through `handler`,
 * with the core answering each `proceed` through `next`, and answers what the job sent to
 * `settle`, how many times it asked to proceed, and what its run returned.
 */
const runJob = (
  title: string,
  handler: FakeLrclibHandler = catalog,
  next: () => Next = () => "ask",
  song?: Song,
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

    const services = yield* Layer.build(
      Layer.mergeAll(
        core.layer,
        Layer.succeed(LrclibClient.LrclibClient, client),
        Layer.succeed(TrackSources.Service, sourcesOf(song)),
        MediaTools.layer.pipe(
          Layer.provideMerge(testConfigLayer({ LIBRARY_ROOTS: song?.root ?? "/nonexistent" })),
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    );

    const job = yield* LyricsJob.handler.pipe(Effect.provideContext(services));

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

  describe.skipIf(!hasFfmpeg)("compared with the song's audio", () => {
    const sung = conversation(5, 48);
    const seconds = Math.ceil((sung.at(-1)?.endMs ?? 0) / 1000) + 10;

    /** What the job settles for a song sung at `sung` whose lyrics LRCLIB has `aheadMs` early. */
    const shiftOf = (aheadMs: number, lines = sung) =>
      Effect.gen(function* () {
        const root = yield* temporaryDirectory("lyrics");
        const song = { root, path: `${root}/Song.wav` };

        yield* Effect.promise(() => writeSpokenWav(song.path, sung, seconds));

        const lrc = lines
          .map(({ startMs }) => {
            const ms = startMs - aheadMs;
            const minutes = String(Math.floor(ms / 60_000)).padStart(2, "0");

            return `[${minutes}:${((ms % 60_000) / 1000).toFixed(2).padStart(5, "0")}]Words they sing`;
          })
          .join("\n");

        const { settled } = yield* runJob(
          "Song",
          () => json(200, { id: 7, instrumental: false, plainLyrics: null, syncedLyrics: lrc }),
          () => "ask",
          song,
        );

        const [only] = settled;

        return only?.outcome === "answered" && only.answer.status === "found"
          ? only.answer.audioShiftMs
          : undefined;
      });

    it("answers how far the audio puts another release's lyrics", () =>
      runScoped(
        Effect.gen(function* () {
          const shift = yield* shiftOf(1800);

          expect(Math.abs((shift ?? 0) - 1800)).toBeLessThanOrEqual(200);
        }),
      ));

    it("moves nothing for lyrics that fit, or that belong to no place in the song", () =>
      runScoped(
        Effect.gen(function* () {
          expect(yield* shiftOf(0)).toBe(0);
          expect(yield* shiftOf(0, conversation(77, 48))).toBe(0);
        }),
      ));
  });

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
});
