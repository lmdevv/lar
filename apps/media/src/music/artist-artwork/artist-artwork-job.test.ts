import { createHash } from "node:crypto";
import { join } from "node:path";

import { ArtistId } from "@lar-media/contracts/ids";
import type { ArtistArtworkTarget } from "@lar-media/contracts/models/music";
import { Lease, serverFunctions } from "@lar-media/contracts/server-functions";
import type { ArtistArtworkTry } from "@lar-media/contracts/server-functions";
import { Clock, Context, Effect, HashSet, Layer, Ref, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { Settled } from "../../core/core-jobs.ts";
import * as CoreSession from "../../core/core-session.ts";
import * as MediaConfig from "../../media-config.ts";
import { makeFakeCore, reply } from "../../testing/fake-core.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import { artPath } from "../art-store.ts";
import * as MusicArt from "../music-art.ts";
import {
  LAR_TEST_TIMEOUT,
  runScoped,
  sizeOf,
  temporaryDirectory,
} from "../testing/music-fixtures.ts";
import * as ArtistArtworkJob from "./artist-artwork-job.ts";
import * as ArtistArtworkClient from "./provider-client.ts";
import {
  type FakeProviderReply,
  type FakeProviderRequest,
  fakeJpeg,
  fakeProviderServer,
  imageReply,
  jsonReply,
  makeTestClient,
} from "./testing.ts";

const LEASE = Schema.decodeSync(Lease)({ jobId: "job-art-1", attempt: 1 });

const ARTIST = ArtistId.make("artist-1");

const PORTRAIT_JPG = fakeJpeg(1000, 1000);

const BANNER_JPG = fakeJpeg(1920, 1080);

const makeTarget = (needsPortrait = true, needsCover = true): ArtistArtworkTarget => ({
  artistId: ARTIST,
  artistName: "Daft Punk",
  albums: ["Discovery"],
  tracks: ["One More Time"],
  needsPortrait,
  needsCover,
  audioDbApiKey: null,
  fanartApiKey: null,
});

const DEFAULT_TARGET: ArtistArtworkTarget = makeTarget(true, true);

type ProceedResult =
  | { readonly next: "ask"; readonly target: ArtistArtworkTarget }
  | { readonly next: "off" | "stale" | "satisfied" };

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

/** Deezer knowing the artist by an album, with a portrait, and no other provider knowing anything. */
const deezerArtist = (req: FakeProviderRequest): FakeProviderReply => {
  switch (req.path) {
    case "/deezer/search/artist":
      return jsonReply(200, {
        data: [{ id: 27, name: "Daft Punk", picture_xl: `http://${req.host}/portrait.jpg` }],
      });
    case "/deezer/artist/27/albums":
      return jsonReply(200, { data: [{ title: "Discovery" }] });
    case "/portrait.jpg":
      return imageReply(PORTRAIT_JPG);
    default:
      return jsonReply(404, {});
  }
};

const runArtworkJob = (options: {
  readonly handler: Parameters<typeof fakeProviderServer>[0];
  readonly proceed?: () => ProceedResult;
  readonly released?: ReadonlyArray<string>;
}) =>
  Effect.gen(function* () {
    const work = yield* temporaryDirectory("artist-art-job");
    const dataDir = join(work, "data");
    const provider = yield* fakeProviderServer(options.handler);
    const settled = yield* Ref.make<ReadonlyArray<ArtistArtworkTry>>([]);
    const proceeds = yield* Ref.make(0);

    const core = yield* makeFakeCore([
      reply(serverFunctions.musicArtistArtworkProceed, () =>
        Ref.update(proceeds, (count) => count + 1).pipe(
          Effect.andThen(
            Effect.sync(
              options.proceed ?? (() => ({ next: "ask" as const, target: DEFAULT_TARGET })),
            ),
          ),
          Effect.map((value) => ({ outcome: "held" as const, value })),
        ),
      ),
      reply(serverFunctions.musicArtistArtworkSettle, ({ result }) =>
        Ref.update(settled, (seen) => [...seen, result]).pipe(
          Effect.as({
            outcome: "held" as const,
            value: {
              saved: result.outcome === "answered" ? ("found" as const) : ("retrying" as const),
              released: [...(options.released ?? [])],
            },
          }),
        ),
      ),
    ]);

    const client = yield* makeTestClient(provider.url);

    const releasedRef = yield* Ref.make(HashSet.empty<string>());
    const collected = yield* Ref.make(0);

    const musicArt = MusicArt.Service.of({
      released: releasedRef,
      scanning: (effect) => effect,
      collectReleased: Ref.update(collected, (count) => count + 1),
    });

    const configContext = yield* Layer.build(testConfigLayer({ DATA_DIR: dataDir }));
    const coreContext = yield* Layer.build(core.layer);

    const job = yield* ArtistArtworkJob.handler.pipe(
      Effect.provideService(CoreSession.Service, Context.get(coreContext, CoreSession.Service)),
      Effect.provideService(ArtistArtworkClient.ArtistArtworkClient, client),
      Effect.provideService(MediaConfig.Service, Context.get(configContext, MediaConfig.Service)),
      Effect.provideService(MusicArt.Service, musicArt),
    );

    const ran = yield* job
      .run(
        {
          lease: LEASE,
          payload: { kind: "music.artistArtwork", artistId: ARTIST, revision: "rev-1" },
        },
        () => Effect.void,
      )
      .pipe(Effect.catchTag("JobFailed", Effect.succeed));

    return {
      ran,
      dataDir,
      settled: yield* Ref.get(settled),
      proceeds: yield* Ref.get(proceeds),
      requests: provider.requests(),
      releasedHashes: Array.from(yield* Ref.get(releasedRef)),
      collectCount: yield* Ref.get(collected),
    };
  });

describe("ArtistArtworkJob", { timeout: LAR_TEST_TIMEOUT }, () => {
  it("settles nothing found when the provider's picture URL is no address", () =>
    runScoped(
      Effect.gen(function* () {
        const result = yield* runArtworkJob({
          handler: (req) =>
            req.path === "/deezer/search/artist"
              ? jsonReply(200, { data: [{ id: 27, name: "Daft Punk", picture_xl: "DEEZER_IMG" }] })
              : deezerArtist(req),
        });

        expect(result.settled).toEqual([
          { outcome: "answered", found: { portrait: null, cover: null } },
        ]);
      }),
    ));

  it("saves valid portrait and cover to ArtStore, settles both, and queues released hashes", () =>
    runScoped(
      Effect.gen(function* () {
        const oldHash = "a".repeat(64);

        const result = yield* runArtworkJob({
          released: [oldHash],
          handler: (req) => {
            switch (req.path) {
              case "/audiodb/api/v1/json/123/search.php":
                return jsonReply(200, {
                  artists: [
                    {
                      idArtist: "1",
                      strArtist: "Daft Punk",
                      strArtistFanart: `http://${req.host}/banner.jpg`,
                    },
                  ],
                });
              case "/audiodb/api/v1/json/123/searchalbum.php":
                return jsonReply(200, { album: [{ idArtist: "1", strAlbum: "Discovery" }] });
              case "/banner.jpg":
                return imageReply(BANNER_JPG);
              default:
                return deezerArtist(req);
            }
          },
        });

        const portraitHash = sha256(PORTRAIT_JPG);
        const coverHash = sha256(BANNER_JPG);

        expect(result.ran).toEqual(new Settled({ outcome: "found" }));
        expect(result.settled).toEqual([
          {
            outcome: "answered",
            found: {
              portrait: { hash: portraitHash, provider: "deezer" },
              cover: { hash: coverHash, provider: "theaudiodb" },
            },
          },
        ]);
        expect(yield* Effect.promise(() => sizeOf(artPath(result.dataDir, portraitHash)))).toBe(
          PORTRAIT_JPG.length,
        );
        expect(yield* Effect.promise(() => sizeOf(artPath(result.dataDir, coverHash)))).toBe(
          BANNER_JPG.length,
        );
        expect(result.releasedHashes).toEqual([oldHash]);
        expect(result.collectCount).toBe(1);
      }),
    ));

  it("sends zero outbound requests when proceed returns off, stale, or satisfied", () =>
    runScoped(
      Effect.gen(function* () {
        for (const next of ["off", "stale", "satisfied"] as const) {
          const result = yield* runArtworkJob({
            handler: () => ({ status: 500, body: "{}" }),
            proceed: () => ({ next }),
          });

          expect(result.ran).toEqual(new Settled({ outcome: next }));
          expect(result.requests).toEqual([]);
          expect(result.settled).toEqual([]);
          expect(result.proceeds).toBe(1);
        }
      }),
    ));

  it("asks to proceed once for requests sent together", () =>
    runScoped(
      Effect.gen(function* () {
        const result = yield* runArtworkJob({ handler: deezerArtist });

        expect(result.requests.length).toBeGreaterThan(3);
        expect(result.proceeds).toBe(1);
      }),
    ));

  it("stops outbound requests seconds after an admin turns remote lookups off", () =>
    runScoped(
      Effect.gen(function* () {
        const live = yield* Clock.Clock;
        let remote = true;
        let skewMs = 0;

        const skewed: Clock.Clock = {
          currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe() + skewMs,
          currentTimeMillis: Effect.sync(() => live.currentTimeMillisUnsafe() + skewMs),
          currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
          currentTimeNanos: live.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: live.monotonicTimeNanos,
          sleep: (duration) => live.sleep(duration),
        };

        const result = yield* runArtworkJob({
          handler: (req) => {
            if (req.path === "/deezer/search/artist") {
              remote = false;
              skewMs = 5000;

              return {
                status: 200,
                body: JSON.stringify({ data: [{ id: 27, name: "Daft Punk" }] }),
              };
            }

            return { status: 200, body: "{}" };
          },
          proceed: () => (remote ? { next: "ask", target: DEFAULT_TARGET } : { next: "off" }),
        }).pipe(Effect.provideService(Clock.Clock, skewed));

        expect(result.ran).toEqual(new Settled({ outcome: "off" }));
        expect(result.requests.map((req) => req.path)).toEqual(["/deezer/search/artist"]);
        expect(result.settled).toEqual([]);
      }),
    ));

  it("settles provider 429 Retry-After as unavailable with pauseMs", () =>
    runScoped(
      Effect.gen(function* () {
        const result = yield* runArtworkJob({
          handler: (req) =>
            req.path.startsWith("/deezer/")
              ? { status: 429, body: "{}", headers: { "retry-after": "12" } }
              : { status: 404, body: "{}" },
          proceed: () => ({
            next: "ask",
            target: makeTarget(true, false),
          }),
        });

        expect(result.settled).toMatchObject([{ outcome: "unavailable", pauseMs: 12_000 }]);
      }),
    ));

  it("saves the portrait it found and settles unavailable when the cover's provider is down", () =>
    runScoped(
      Effect.gen(function* () {
        const result = yield* runArtworkJob({
          handler: (req) => {
            return req.path === "/audiodb/api/v1/json/123/search.php"
              ? jsonReply(503, {}, { "retry-after": "20" })
              : deezerArtist(req);
          },
        });

        const portraitHash = sha256(PORTRAIT_JPG);

        expect(result.settled).toMatchObject([
          {
            outcome: "unavailable",
            pauseMs: 20_000,
            found: { portrait: { hash: portraitHash, provider: "deezer" }, cover: null },
          },
        ]);
        expect(yield* Effect.promise(() => sizeOf(artPath(result.dataDir, portraitHash)))).toBe(
          PORTRAIT_JPG.length,
        );
      }),
    ));

  it("settles malformed provider JSON as a failed try", () =>
    runScoped(
      Effect.gen(function* () {
        const result = yield* runArtworkJob({
          handler: (req) =>
            req.path.startsWith("/deezer/")
              ? { status: 200, body: "{not-json" }
              : { status: 404, body: "{}" },
          proceed: () => ({
            next: "ask",
            target: makeTarget(true, false),
          }),
        });

        expect(result.settled).toMatchObject([{ outcome: "failed" }]);
      }),
    ));
});
