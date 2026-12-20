import { createServer } from "node:http";

import { NodeServices } from "@effect/platform-node";
import { assert, layer } from "@effect/vitest";
import { Effect, FileSystem, Layer, Predicate } from "effect";

import * as MediaTools from "../../media/media-tools.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import { localUpstream } from "../radio/testing.ts";
import { decodeRgba } from "../testing/cover-images.ts";
import { ffmpeg, LAR_TEST_TIMEOUT } from "../testing/music-songs.ts";
import { make } from "./artwork.ts";

const services = Layer.mergeAll(
  NodeServices.layer,
  localUpstream,
  MediaTools.layer.pipe(Layer.provide(testConfigLayer({}))),
);

const fixture = Effect.gen(function* () {
  const requests: Array<string> = [];
  const images = new Map<string, Uint8Array>();

  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push(path);

    if (path === "/blocked")
      return response
        .writeHead(302, {
          location:
            "http://127.0.0.1:" + new URL("http://" + request.headers.host).port + "/private",
        })
        .end();

    if (path === "/playlist")
      return response.writeHead(200, { "content-type": "audio/x-mpegurl" }).end("/private");

    const bytes = images.get(path);

    if (bytes === undefined) return response.writeHead(404).end();

    return response.writeHead(200, { "content-type": "application/octet-stream" }).end(bytes);
  });

  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );
  const address = server.address();

  if (address === null || Predicate.isString(address))
    return yield* Effect.die("Logo fixture failed to bind");

  return { base: "http://station.test:" + String(address.port), requests, images };
});

const logoImage = Effect.fnUntraced(function* (extension: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.makeTempFileScoped({ suffix: "." + extension });
  const size = extension === "ico" ? "64x64" : "512x384";

  const image =
    extension === "png"
      ? "color=white:s=128x128,format=rgba,pad=512:384:192:128:white@0"
      : "color=red:s=" + size;

  yield* Effect.promise(() => ffmpeg(["-f", "lavfi", "-i", image, "-frames:v", "1", file]));

  return yield* fs.readFile(file);
});

layer(services, { excludeTestServices: true })((it) => {
  it.effect(
    "shares downloads and serves a small square JPEG for each supported station image",
    () =>
      Effect.gen(function* () {
        const { base, requests, images } = yield* fixture;
        const fs = yield* FileSystem.FileSystem;
        const logo = yield* make;

        for (const extension of ["png", "jpg", "webp", "ico", "gif"]) {
          const path = "/" + extension;
          images.set(path, yield* logoImage(extension));
          const url = base + path;
          const [first, second] = yield* Effect.all([logo(url), logo(url)], { concurrency: 2 });
          assert.strictEqual(first, second);
          assert.strictEqual(yield* logo(url), first);

          if (first === null) assert.fail("Expected a logo for " + extension);
          assert.match(first, /^data:image\/jpeg;base64,\/9j\//u);
          assert.isAtMost(first.length, 32 * 1024);
          const output = yield* fs.makeTempFileScoped();
          yield* fs.writeFile(output, Buffer.from(first.slice(first.indexOf(",") + 1), "base64"));
          const image = yield* Effect.promise(() => decodeRgba(output));
          assert.strictEqual(image.width, 192);
          assert.strictEqual(image.height, 192);
          const center = ((image.height / 2) * image.width + image.width / 2) * 4;
          assert.isAbove(image.data[center] ?? 0, 200);

          if (extension === "png") {
            assert.isAbove(image.data[center + 1] ?? 0, 200);
            const transparent = (image.height / 2) * image.width * 4;
            assert.approximately(image.data[transparent] ?? 0, 118, 10);
          } else assert.isBelow(image.data[center + 1] ?? 255, 40);

          if (extension !== "ico") assert.approximately(image.data[1] ?? 0, 118, 10);
        }

        assert.deepStrictEqual(requests, ["/png", "/jpg", "/webp", "/ico", "/gif"]);
      }),
    LAR_TEST_TIMEOUT,
  );

  it.effect(
    "rejects local redirects, playlists, missing, oversized and malformed images and caches misses",
    () =>
      Effect.gen(function* () {
        const { base, requests, images } = yield* fixture;
        const logo = yield* make;
        const oversized = Buffer.alloc(1024 * 1024 + 1);
        oversized.set(yield* logoImage("png"));
        images.set("/oversized", oversized);
        images.set("/invalid", Buffer.from("<svg/>"));

        for (const path of ["/blocked", "/playlist", "/missing", "/oversized", "/invalid"]) {
          assert.isNull(yield* logo(base + path));
          assert.isNull(yield* logo(base + path));
        }

        assert.deepStrictEqual(requests, [
          "/blocked",
          "/playlist",
          "/missing",
          "/oversized",
          "/invalid",
        ]);
      }),
  );
});
