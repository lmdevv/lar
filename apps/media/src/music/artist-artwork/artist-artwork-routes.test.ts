import { createHash } from "node:crypto";
import { join } from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ArtistId } from "@lar-media/contracts/ids";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import * as FakeConvex from "@lar-media/sdk/testing/fake-convex";
import { Effect, HashSet, Layer, Ref, type Schema } from "effect";
import { HttpRouter } from "effect/http";

import * as CoreCallers from "../../core/core-callers.ts";
import * as Hardening from "../../http/hardening.ts";
import { makeFakeCore, reply } from "../../testing/fake-core.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import { artDirectory, artPath } from "../art-store.ts";
import * as MusicArt from "../music-art.ts";
import { listNames, sizeOf, temporaryDirectory } from "../testing/music-fixtures.ts";
import * as ArtistArtworkRoutes from "./artist-artwork-routes.ts";
import { fakeJpeg, fakePng } from "./testing.ts";

const ARTIST_ID = ArtistId.make("artist-42");

const VALID_PNG = fakePng(512, 512);

const VALID_JPG = fakeJpeg(1600, 900);

const TINY_PNG = fakePng(50, 50);

/** A JPEG of `size` bytes, most of them after its header. */
const photoOf = (size: number): Buffer => {
  const photo = Buffer.alloc(size);

  photo.set(VALID_JPG);

  return photo;
};

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const start = Effect.fnUntraced(function* (options: {
  readonly scopes: ReadonlyArray<string>;
  readonly allowed: boolean;
  readonly released?: ReadonlyArray<string>;
}) {
  const work = yield* temporaryDirectory("artist-art-route");
  const dataDir = join(work, "data");
  const authCore = yield* FakeConvex.make;

  yield* authCore.reply(
    "core/auth/sessions:current",
    FakeConvex.Reply.Success({
      value: {
        userId: "manager-1",
        sessionId: "session-1",
        role: "admin",
        scopes: [...options.scopes],
        device: null,
      },
    }),
  );

  const overrides = yield* Ref.make<
    ReadonlyArray<{ readonly artistId: string; readonly slot: string; readonly hash: string }>
  >([]);

  const serverCore = yield* makeFakeCore([
    reply(serverFunctions.musicArtistCanManage, () => Effect.succeed({ allowed: options.allowed })),
    reply(serverFunctions.musicArtistSetOverride, (args) =>
      Ref.update(overrides, (seen) => [...seen, args]).pipe(
        Effect.as({ released: [...(options.released ?? [])] }),
      ),
    ),
  ]);

  const releasedRef = yield* Ref.make(HashSet.empty<string>());
  const collected = yield* Ref.make(0);

  const musicArt = Layer.succeed(
    MusicArt.Service,
    MusicArt.Service.of({
      released: releasedRef,
      scanning: (effect) => effect,
      collectReleased: Ref.update(collected, (count) => count + 1),
    }),
  );

  const routes = Layer.mergeAll(ArtistArtworkRoutes.layer, Hardening.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        CoreCallers.layer(authCore.url),
        serverCore.layer,
        testConfigLayer({ DATA_DIR: dataDir }).pipe(Layer.orDie),
        musicArt,
      ),
    ),
  );

  const app = HttpRouter.toWebHandler(routes, { disableLogger: true });

  yield* Effect.addFinalizer(() => Effect.promise(app.dispose));

  const post = (body: Schema.JsonObject, token: string | null = "manager-token") =>
    Effect.promise(async () => {
      const headers = new Headers({ "content-type": "application/json" });

      if (token !== null) headers.set("authorization", `Bearer ${token}`);

      const sent = JSON.stringify(body);

      headers.set("content-length", String(Buffer.byteLength(sent)));

      const response = await app.handler(
        new Request("https://lar.test/api/music/artists/artwork", {
          method: "POST",
          headers,
          body: sent,
        }),
      );

      const json: unknown =
        response.headers.get("content-type")?.includes("application/json") === true
          ? await response.json()
          : null;

      return { status: response.status, body: json };
    });

  return { dataDir, post, overrides, releasedRef, collected };
});

describe("artistArtwork.upload route", () => {
  it.effect(
    "stores validated portrait and cover uploads, sets overrides, and collects released hashes",
    () =>
      Effect.gen(function* () {
        const oldHash = "b".repeat(64);

        const { dataDir, post, overrides, releasedRef, collected } = yield* start({
          scopes: ["music:edit"],
          allowed: true,
          released: [oldHash],
        });

        const pngBase64 = Buffer.from(VALID_PNG).toString("base64");

        const portraitReply = yield* post({
          artistId: ARTIST_ID,
          slot: "portrait",
          imageBase64: `data:image/png;base64,${pngBase64}`,
        });

        const portraitHash = sha256(VALID_PNG);

        assert.deepStrictEqual(portraitReply, {
          status: 200,
          body: { artHash: portraitHash, slot: "portrait" },
        });
        assert.strictEqual(
          yield* Effect.promise(() => sizeOf(artPath(dataDir, portraitHash))),
          VALID_PNG.length,
        );

        const jpgBase64 = Buffer.from(VALID_JPG).toString("base64");

        const coverReply = yield* post({
          artistId: ARTIST_ID,
          slot: "cover",
          imageBase64: jpgBase64,
        });

        const coverHash = sha256(VALID_JPG);

        assert.deepStrictEqual(coverReply, {
          status: 200,
          body: { artHash: coverHash, slot: "cover" },
        });
        assert.deepStrictEqual(yield* Ref.get(overrides), [
          { artistId: ARTIST_ID, slot: "portrait", hash: portraitHash },
          { artistId: ARTIST_ID, slot: "cover", hash: coverHash },
        ]);
        assert.deepStrictEqual(Array.from(yield* Ref.get(releasedRef)), [oldHash]);
        assert.strictEqual(yield* Ref.get(collected), 2);
      }),
  );

  it.effect("takes a photo of several megabytes and refuses one over 12 MiB", () =>
    Effect.gen(function* () {
      const { dataDir, post } = yield* start({ scopes: ["music:edit"], allowed: true });

      const upload = (photo: Buffer) =>
        post({ artistId: ARTIST_ID, slot: "cover", imageBase64: photo.toString("base64") });

      const photo = photoOf(5 * 1024 * 1024);
      const largest = photoOf(12 * 1024 * 1024);

      assert.strictEqual((yield* upload(photo)).status, 200);
      assert.strictEqual((yield* upload(largest)).status, 200);
      assert.strictEqual(
        yield* Effect.promise(() => sizeOf(artPath(dataDir, sha256(photo)))),
        photo.length,
      );
      assert.strictEqual((yield* upload(photoOf(12 * 1024 * 1024 + 300))).status, 400);
      assert.strictEqual((yield* upload(photoOf(13 * 1024 * 1024))).status, 413);
    }),
  );

  it.effect(
    "rejects unauthenticated, missing-scope, and non-manager callers without writing to ArtStore",
    () =>
      Effect.gen(function* () {
        const noManage = yield* start({ scopes: ["music:edit"], allowed: false });

        const validPayload = {
          artistId: ARTIST_ID,
          slot: "portrait",
          imageBase64: Buffer.from(VALID_PNG).toString("base64"),
        };

        assert.strictEqual((yield* noManage.post(validPayload, null)).status, 401);
        assert.strictEqual((yield* noManage.post(validPayload)).status, 403);
        assert.deepStrictEqual(yield* Ref.get(noManage.overrides), []);
        assert.deepStrictEqual(yield* listNames(artDirectory(noManage.dataDir)), []);

        const readOnly = yield* start({ scopes: ["music:read"], allowed: true });

        assert.strictEqual((yield* readOnly.post(validPayload)).status, 403);
        assert.deepStrictEqual(yield* Ref.get(readOnly.overrides), []);
      }),
  );

  it.effect(
    "rejects malformed base64, SVG data URLs, non-images, and undersized images with 400",
    () =>
      Effect.gen(function* () {
        const { dataDir, post, overrides } = yield* start({
          scopes: ["music:edit"],
          allowed: true,
        });

        const cases: ReadonlyArray<string> = [
          "not!valid!base64",
          `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`,
          Buffer.from("plain text file").toString("base64"),
          Buffer.from(TINY_PNG).toString("base64"),
        ];

        for (const imageBase64 of cases) {
          const answer = yield* post({ artistId: ARTIST_ID, slot: "portrait", imageBase64 });

          assert.strictEqual(answer.status, 400);
        }

        assert.deepStrictEqual(yield* Ref.get(overrides), []);
        assert.deepStrictEqual(yield* listNames(artDirectory(dataDir)), []);
      }),
  );
});
