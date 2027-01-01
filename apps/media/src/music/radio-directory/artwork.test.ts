import { join } from "node:path";

import { NodeServices } from "@effect/platform-node";
import { assert, layer } from "@effect/vitest";
import { Clock, Effect, Fiber, FileSystem, Layer, Schedule } from "effect";
import { TestClock } from "effect/testing";

import * as MediaTools from "../../media/media-tools.ts";
import { testConfigLayer } from "../../testing/test-config.ts";
import { localUpstream, serveStation } from "../radio/testing.ts";
import { decodeRgba } from "../testing/cover-images.ts";
import { ffmpeg, LAR_TEST_TIMEOUT } from "../testing/music-songs.ts";
import { discoverHomepageIcons, make } from "./artwork.ts";

const services = Layer.mergeAll(
  NodeServices.layer,
  localUpstream,
  MediaTools.layer.pipe(Layer.provide(testConfigLayer({}))),
);

const fixture = Effect.gen(function* () {
  const requests: Array<string> = [];
  const bodies = new Map<string, { readonly contentType: string; readonly bytes: Uint8Array }>();
  const stalled = new Set<string>();

  const base = yield* serveStation((request, response) => {
    const path = request.url ?? "";
    requests.push(path);

    if (stalled.has(path)) return;

    if (path === "/blocked") {
      response
        .writeHead(302, {
          location:
            "http://127.0.0.1:" + new URL("http://" + request.headers.host).port + "/private",
        })
        .end();

      return;
    }

    if (path === "/playlist") {
      response.writeHead(200, { "content-type": "audio/x-mpegurl" }).end("/private");

      return;
    }

    const entry = bodies.get(path);

    if (entry === undefined) {
      response.writeHead(404).end();

      return;
    }

    response.writeHead(200, { "content-type": entry.contentType }).end(entry.bytes);
  });

  const setImage = (path: string, bytes: Uint8Array) =>
    bodies.set(path, { contentType: "application/octet-stream", bytes });

  const setHtml = (path: string, html: string) =>
    bodies.set(path, { contentType: "text/html; charset=utf-8", bytes: Buffer.from(html) });

  return { base, requests, setImage, setHtml, stall: (path: string) => stalled.add(path) };
});

const solidImage = Effect.fnUntraced(function* (
  extension: string,
  size: string,
  color: string = "red",
  transparent: boolean = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* fs.makeTempFileScoped({ suffix: "." + extension });

  const source = transparent
    ? `color=${color}:s=128x128,format=rgba,pad=${size}:(ow-iw)/2:(oh-ih)/2:white@0`
    : `color=${color}:s=${size}`;

  yield* Effect.promise(() => ffmpeg(["-f", "lavfi", "-i", source, "-frames:v", "1", file]));

  return yield* fs.readFile(file);
});

const multiSizeIco = Effect.fnUntraced(function* () {
  const small = yield* solidImage("png", "16x16", "blue");
  const large = yield* solidImage("png", "48x48", "red");
  const header = Buffer.alloc(6 + 2 * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(2, 4);

  const writeEntry = (
    slot: number,
    width: number,
    height: number,
    size: number,
    offset: number,
  ) => {
    const base = 6 + slot * 16;
    header[base] = width;
    header[base + 1] = height;
    header.writeUInt16LE(1, base + 4);
    header.writeUInt16LE(32, base + 6);
    header.writeUInt32LE(size, base + 8);
    header.writeUInt32LE(offset, base + 12);
  };

  writeEntry(0, 16, 16, small.length, header.length);
  writeEntry(1, 48, 48, large.length, header.length + small.length);

  return Buffer.concat([header, small, large]);
});

const decodeDataUrl = Effect.fnUntraced(function* (dataUrl: string) {
  const fs = yield* FileSystem.FileSystem;
  const output = yield* fs.makeTempFileScoped();
  yield* fs.writeFile(output, Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64"));

  return yield* Effect.promise(() => decodeRgba(output));
});

layer(services, { excludeTestServices: true })((it) => {
  it.effect(
    "preserves sharp high-res artwork, keeps transparency, and avoids upscaling small logos",
    () =>
      Effect.gen(function* () {
        const { base, requests, setImage } = yield* fixture;
        const logo = yield* make;

        setImage("/png", yield* solidImage("png", "512:384", "white", true));
        setImage("/jpg", yield* solidImage("jpg", "600x600", "red"));
        setImage("/webp", yield* solidImage("webp", "256x256", "red"));
        setImage("/ico", yield* solidImage("ico", "64x64", "red"));
        setImage("/gif", yield* solidImage("gif", "512x384", "red"));

        for (const [path, expected] of [
          ["/png", { prefix: /^data:image\/png;base64,iVBORw0KGgo/u, width: 512, height: 384 }],
          ["/jpg", { prefix: /^data:image\/jpeg;base64,\/9j\//u, width: 512, height: 512 }],
          ["/webp", { prefix: /^data:image\/jpeg;base64,\/9j\//u, width: 256, height: 256 }],
          ["/ico", { prefix: /^data:image\/jpeg;base64,\/9j\//u, width: 64, height: 64 }],
          ["/gif", { prefix: /^data:image\/png;base64,iVBORw0KGgo/u, width: 512, height: 384 }],
        ] as const) {
          const url = base + path;

          const [first, second] = yield* Effect.all(
            [
              logo({ faviconUrl: url, homepageUrl: null }),
              logo({ faviconUrl: url, homepageUrl: null }),
            ],
            { concurrency: 2 },
          );

          assert.strictEqual(first, second);
          assert.strictEqual(yield* logo({ faviconUrl: url, homepageUrl: null }), first);

          if (first === null) assert.fail("Expected a logo for " + path);
          assert.match(first, expected.prefix);
          assert.isAtMost(first.length, 256 * 1024);

          const image = yield* decodeDataUrl(first);
          assert.strictEqual(image.width, expected.width);
          assert.strictEqual(image.height, expected.height);
          const center = ((image.height / 2) * image.width + image.width / 2) * 4;
          assert.isAbove(image.data[center] ?? 0, 200);

          if (path === "/png") {
            assert.isAbove(image.data[center + 1] ?? 0, 200);
            assert.strictEqual(image.data[3] ?? 255, 0);
          } else {
            assert.isBelow(image.data[center + 1] ?? 255, 40);
          }
        }

        assert.deepStrictEqual(requests, ["/png", "/jpg", "/webp", "/ico", "/gif"]);
      }),
    LAR_TEST_TIMEOUT,
  );

  it.effect("picks the largest stream inside a multi-size ICO instead of stream 0", () =>
    Effect.gen(function* () {
      const { base, setImage } = yield* fixture;
      const logo = yield* make;

      setImage("/multi.ico", yield* multiSizeIco());
      const encoded = yield* logo({ faviconUrl: base + "/multi.ico", homepageUrl: null });

      if (encoded === null) assert.fail("Expected a logo from multi-size ICO");
      const image = yield* decodeDataUrl(encoded);
      assert.strictEqual(image.width, 48);
      assert.strictEqual(image.height, 48);
      const center = ((image.height / 2) * image.width + image.width / 2) * 4;
      assert.isAbove(image.data[center] ?? 0, 200);
      assert.isBelow(image.data[center + 2] ?? 255, 40);
    }),
  );

  it.effect(
    "upgrades tiny or missing favicons from the station homepage while ignoring wide og banners",
    () =>
      Effect.gen(function* () {
        const { base, setImage, setHtml } = yield* fixture;
        const logo = yield* make;

        setImage("/tiny.ico", yield* solidImage("ico", "32x32", "blue"));
        setImage("/square-og.png", yield* solidImage("png", "300x300", "green"));
        setImage("/wide-og.jpg", yield* solidImage("jpg", "800x400", "yellow"));
        setImage("/touch.png", yield* solidImage("png", "180x180", "red"));

        setHtml(
          "/square-home",
          '<html><head><meta property="og:image" content="/square-og.png"></head></html>',
        );
        setHtml(
          "/wide-home",
          '<html><head><meta property="og:image" content="/wide-og.jpg"></head></html>',
        );
        setHtml(
          "/touch-home",
          '<html><head><link rel="apple-touch-icon" sizes="180x180" href="/touch.png"></head></html>',
        );

        const upgraded = yield* logo({
          faviconUrl: base + "/tiny.ico",
          homepageUrl: base + "/square-home",
        });

        if (upgraded === null) assert.fail("Expected upgraded square og:image");
        const square = yield* decodeDataUrl(upgraded);
        assert.strictEqual(square.width, 300);
        assert.strictEqual(square.height, 300);

        const keptFavicon = yield* logo({
          faviconUrl: base + "/tiny.ico",
          homepageUrl: base + "/wide-home",
        });

        if (keptFavicon === null) assert.fail("Expected favicon fallback when og:image is wide");
        const tiny = yield* decodeDataUrl(keptFavicon);
        assert.strictEqual(tiny.width, 32);
        assert.strictEqual(tiny.height, 32);

        const fromHomeOnly = yield* logo({
          faviconUrl: null,
          homepageUrl: base + "/touch-home",
        });

        if (fromHomeOnly === null) assert.fail("Expected touch icon when favicon is absent");
        const touch = yield* decodeDataUrl(fromHomeOnly);
        assert.strictEqual(touch.width, 180);
        assert.strictEqual(touch.height, 180);
      }),
    LAR_TEST_TIMEOUT,
  );

  it.effect(
    "preserves transparency for palette-indexed PNGs with tRNS alpha",
    () =>
      Effect.gen(function* () {
        const { base, setImage } = yield* fixture;
        const fs = yield* FileSystem.FileSystem;
        const logo = yield* make;

        const paletteBytes = yield* fs.readFile(
          join(import.meta.dirname, "../../testing/fixtures/covers/palette.png"),
        );

        setImage("/palette.png", paletteBytes);
        const encoded = yield* logo({ faviconUrl: base + "/palette.png", homepageUrl: null });

        if (encoded === null) assert.fail("Expected encoded palette PNG");
        assert.match(encoded, /^data:image\/png;base64,iVBORw0KGgo/u);
        const image = yield* decodeDataUrl(encoded);
        assert.strictEqual(image.width, 320);
        assert.strictEqual(image.height, 320);
        assert.strictEqual(image.data[3] ?? 255, 0);
        const center = ((image.height / 2) * image.width + image.width / 2) * 4;
        assert.isBelow(image.data[center] ?? 255, 40);
        assert.isAbove(image.data[center + 1] ?? 0, 200);
        assert.strictEqual(image.data[center + 3] ?? 0, 255);
      }),
    LAR_TEST_TIMEOUT,
  );

  it.effect(
    "falls back to the downloaded favicon when homepage icon candidates stall",
    () =>
      Effect.gen(function* () {
        const { base, requests, setImage, setHtml, stall } = yield* fixture;
        const logo = yield* make;

        setImage("/tiny-stall.ico", yield* solidImage("ico", "32x32", "red"));
        stall("/slow-1.png");
        stall("/slow-2.png");
        stall("/slow-3.png");
        setHtml(
          "/slow-home",
          '<html><head><link rel="apple-touch-icon" sizes="180x180" href="/slow-1.png"><link rel="apple-touch-icon" sizes="152x152" href="/slow-2.png"><meta property="og:image" content="/slow-3.png"></head></html>',
        );

        const clock = yield* TestClock.make();

        const looking = yield* logo({
          faviconUrl: base + "/tiny-stall.ico",
          homepageUrl: base + "/slow-home",
        }).pipe(Effect.provideService(Clock.Clock, clock), Effect.forkChild);

        yield* clock.withLive(
          Effect.sync(() => requests.includes("/slow-1.png")).pipe(
            Effect.repeat({
              until: (asked) => asked,
              schedule: Schedule.spaced("20 millis"),
              times: 500,
            }),
          ),
        );
        yield* clock.adjust("5 seconds");
        const encoded = yield* Fiber.join(looking);

        if (encoded === null) assert.fail("Expected favicon fallback after homepage timeout");
        const image = yield* decodeDataUrl(encoded);
        assert.strictEqual(image.width, 32);
        assert.strictEqual(image.height, 32);
      }),
    LAR_TEST_TIMEOUT,
  );

  it.effect(
    "rejects local redirects, playlists, missing, oversized and malformed images and caches misses",
    () =>
      Effect.gen(function* () {
        const { base, requests, setImage } = yield* fixture;
        const logo = yield* make;
        const oversized = Buffer.alloc(2 * 1024 * 1024 + 1);
        oversized.set(yield* solidImage("png", "64x64", "red"));
        setImage("/oversized", oversized);
        setImage("/invalid", Buffer.from("<svg/>"));

        for (const path of ["/blocked", "/playlist", "/missing", "/oversized", "/invalid"]) {
          assert.isNull(yield* logo({ faviconUrl: base + path, homepageUrl: null }));
          assert.isNull(yield* logo({ faviconUrl: base + path, homepageUrl: null }));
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

  it("extracts and prioritizes homepage icon candidates", () => {
    const html = `
      <head>
        <link rel="icon" sizes="16x16" href="/small.png">
        <link rel="icon" sizes="192x192" href="/icon-192.png">
        <link rel="apple-touch-icon" sizes="120x120" href="/touch-120.png">
        <link rel="apple-touch-icon" sizes="180x180" href="/touch-180.png">
        <link rel="apple-touch-icon" href="javascript:alert(1)">
        <meta property="og:image" content="https://cdn.example.com/logo.png">
        <meta name="twitter:image" content="https://user:pass@cdn.example.com/secret.png">
      </head>
    `;

    assert.deepStrictEqual(discoverHomepageIcons(html, "https://radio.example/station/"), [
      { url: "https://radio.example/touch-180.png", kind: "touch", declaredSize: 180 },
      { url: "https://radio.example/touch-120.png", kind: "touch", declaredSize: 120 },
      { url: "https://radio.example/icon-192.png", kind: "icon", declaredSize: 192 },
      { url: "https://radio.example/apple-touch-icon.png", kind: "touch", declaredSize: 0 },
      { url: "https://cdn.example.com/logo.png", kind: "og", declaredSize: 0 },
    ]);
  });
});
