import { isIP } from "node:net";
import { gzipSync } from "node:zlib";

import { NodeServices } from "@effect/platform-node";
import { assert, describe, it, layer } from "@effect/vitest";
import { Internal, NotFound } from "@lar-media/contracts/errors";
import { Effect, Fiber, FileSystem, Path, Queue } from "effect";
import { HttpClient, type HttpClientRequest, HttpClientResponse } from "effect/http";
import { TestClock } from "effect/testing";

import * as CachePruner from "../../cache-pruner.ts";
import { guardedLookup } from "../../http/guarded-client.ts";
import { RELEASE } from "../../release.ts";
import { stationUrl } from "./network.ts";
import { make } from "./provider.ts";

const jazz = {
  stationuuid: "ffc0d701-f43b-4232-8be6-f7ff72add8ef",
  name: "  Radio Jazz  ",
  url: "http://radio.example/playlist",
  url_resolved: "https://radio.example/stream",
  lastcheckok: 1,
  country: "Germany",
  countrycode: "DE",
  language: "English, German",
  tags: "Jazz, swing, jazz",
  codec: "MP3",
  bitrate: 128,
  hls: 0,
  homepage: "http://user:password@radio.example/",
  favicon: "http://169.254.169.254/favicon.png",
};

const folk = {
  ...jazz,
  stationuuid: "9afeaf65-bb57-4d76-892d-c7a39fc69330",
  name: 'FM }, "folk"',
  url_resolved: "",
  language: "german",
  tags: "folk",
  codec: "AAC",
  bitrate: 96,
  hls: 1,
};

const body = JSON.stringify([
  jazz,
  folk,
  { ...jazz, name: "Broken", lastcheckok: 0 },
  { ...jazz, name: "Credentials", url_resolved: "https://listener:password@private.example/" },
  { ...jazz, url_resolved: "http://[::ffff:10.0.0.1]/" },
  { ...jazz, stationuuid: "invalid" },
  { name: "Invalid" },
]);

const setup = Effect.fnUntraced(function* (answer: () => Response | Effect.Effect<Response>) {
  yield* TestClock.setTime(0);
  const fs = yield* FileSystem.FileSystem;
  const dataDir = yield* fs.makeTempDirectoryScoped({ prefix: "radio-directory-" });
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];

  const sent = yield* Queue.unbounded<void>();

  const client = HttpClient.make((request) => {
    requests.push(request);
    Queue.offerUnsafe(sent, undefined);

    const result = answer();

    return (result instanceof Response ? Effect.succeed(result) : result).pipe(
      Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
    );
  });

  const open = make(
    Effect.succeed(["127.0.0.1", "evil.test", "de1.api.radio-browser.info"]),
    dataDir,
    Effect.succeed(0),
  ).pipe(Effect.provideService(HttpClient.HttpClient, client));

  const resolveOnce = (id: string) =>
    Effect.scoped(Effect.flatMap(open, (directory) => directory.resolve(id)));

  return { open, resolveOnce, requests, dataDir, sent };
});

const valid = () => new Response(body);

const withEtag = () => new Response(body, { headers: { etag: '"night"' } });

const offline = () => new Response(null, { status: 503 });

const connect = (addresses: ReadonlyArray<string>, error: Error | null = null) => {
  const records = addresses.map((address) => ({ address, family: isIP(address) }));
  const lookup = guardedLookup((_host, _options, done) => done(error, records));
  let allowed = false;
  lookup("de1.api.radio-browser.info", { all: true }, (failure, resolved) => {
    allowed = failure === null;

    if (allowed) assert.deepStrictEqual(resolved, records);
  });

  return allowed;
};

describe("Radio Browser", () => {
  layer(NodeServices.layer)((test) => {
    test.effect(
      "filters a gzip catalog, counts each station once and resolves only healthy stations",
      () =>
        Effect.gen(function* () {
          const { open, requests } = yield* setup(
            () => new Response(gzipSync(body), { headers: { "content-encoding": "gzip" } }),
          );

          const directory = yield* open;

          const matches = yield* directory.search({
            query: "Jazz",
            country: "germany",
            language: "english",
            genre: "JAZZ",
            tag: "swing",
            codec: "mp3",
            bitrate: 128,
          });

          assert.strictEqual(matches.length, 1);
          const station = yield* directory.resolve(jazz.stationuuid);
          assert.strictEqual(station.name, "Radio Jazz");
          assert.strictEqual(station.streamUrl, jazz.url_resolved);
          assert.strictEqual(station.homepageUrl, null);
          assert.strictEqual(station.faviconUrl, null);
          assert.deepStrictEqual(matches, [station]);
          assert.deepStrictEqual(yield* directory.search({ query: "Jazz", bitrate: 96 }), []);
          const other = yield* directory.resolve(folk.stationuuid);
          assert.strictEqual(other.streamUrl, folk.url);
          assert.isTrue(other.isHls);
          assert.deepStrictEqual(yield* directory.search({ country: "de", offset: 1 }), [other]);
          assert.instanceOf(
            yield* directory.resolve("811f35df-6a55-4289-93ff-97bb100abb09").pipe(Effect.flip),
            NotFound,
          );

          for (const [facet, value] of [
            ["country", "DE"],
            ["language", "english"],
            ["tag", "jazz"],
            ["genre", "jazz"],
            ["codec", "MP3"],
            ["bitrate", "128"],
          ] as const) {
            assert.deepStrictEqual(yield* directory.facets({ facet, tag: "swing", limit: 1 }), [
              { value, count: 1 },
            ]);
          }

          assert.deepStrictEqual(yield* directory.facets({ facet: "language" }), [
            { value: "german", count: 2 },
            { value: "english", count: 1 },
          ]);
          assert.strictEqual(requests.length, 1);
          assert.strictEqual(
            requests[0]?.url,
            "https://de1.api.radio-browser.info/json/stations/search?hidebroken=true&order=clickcount&reverse=true&limit=100000",
          );
          assert.strictEqual(requests[0]?.headers["user-agent"], `Lar/${RELEASE}`);
          assert.strictEqual(requests[0]?.headers["accept-encoding"], "gzip");
        }),
    );

    test.effect(
      "warms the directory nightly without a listener and survives an offline restart",
      () =>
        Effect.gen(function* () {
          let answer = withEtag;
          const { open, requests, sent } = yield* setup(() => answer());

          yield* Effect.scoped(
            Effect.gen(function* () {
              const directory = yield* open;
              yield* TestClock.adjust("2 hours");
              assert.isEmpty(requests);
              yield* TestClock.adjust("1 hour");
              yield* Queue.take(sent);
              assert.strictEqual(requests.length, 1);
              assert.strictEqual((yield* directory.resolve(jazz.stationuuid)).name, "Radio Jazz");

              answer = () => new Response(null, { status: 304 });
              yield* TestClock.adjust("24 hours");
              yield* Queue.take(sent);
              assert.strictEqual(requests.length, 2);
              assert.strictEqual(requests[1]?.headers["if-none-match"], '"night"');
              yield* directory.search({});
            }),
          );

          answer = offline;
          yield* TestClock.adjust("25 hours");
          assert.strictEqual(requests.length, 2);
          const restarted = yield* open;
          assert.strictEqual((yield* restarted.resolve(jazz.stationuuid)).name, "Radio Jazz");
          assert.strictEqual(requests.length, 4);
        }),
    );

    test.effect("retries a failed cold night and refreshes changed data without a search", () =>
      Effect.gen(function* () {
        let answer = offline;
        const { open, requests, sent } = yield* setup(() => answer());
        const directory = yield* open;
        yield* TestClock.adjust("3 hours");
        yield* Queue.takeN(sent, 2);
        assert.strictEqual(requests.length, 2);
        assert.instanceOf(yield* directory.search({}).pipe(Effect.flip), Internal);

        answer = valid;
        yield* TestClock.adjust("24 hours");
        yield* Queue.take(sent);
        assert.strictEqual(requests.length, 3);
        assert.strictEqual((yield* directory.resolve(jazz.stationuuid)).name, "Radio Jazz");

        answer = () => new Response(JSON.stringify([{ ...jazz, name: "New Jazz" }]));
        yield* TestClock.adjust("24 hours");
        yield* Queue.take(sent);
        assert.strictEqual(requests.length, 4);
        assert.strictEqual((yield* directory.resolve(jazz.stationuuid)).name, "New Jazz");
        assert.strictEqual(requests.length, 4);
      }),
    );

    test.effect("skips the nightly download after a recent search and coalesces the next one", () =>
      Effect.gen(function* () {
        const { open, requests } = yield* setup(valid);
        const directory = yield* open;

        yield* TestClock.adjust("175 minutes");
        yield* directory.search({});
        yield* TestClock.adjust("5 minutes");
        yield* directory.search({});
        assert.strictEqual(requests.length, 1);

        yield* TestClock.adjust("24 hours");
        yield* directory.search({});
        assert.strictEqual(requests.length, 2);
      }),
    );

    test.effect("shares concurrent reads and renews an expired disk snapshot on ETag 304", () =>
      Effect.gen(function* () {
        let fresh = true;

        const { open, resolveOnce, requests } = yield* setup(() =>
          fresh
            ? new Response(body, { headers: { etag: '"one"' } })
            : new Response(null, { status: 304 }),
        );

        const directory = yield* open;

        const [station] = yield* Effect.all(
          [directory.resolve(jazz.stationuuid), directory.search({})],
          { concurrency: 2 },
        );

        fresh = false;
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(yield* resolveOnce(jazz.stationuuid), station);
        assert.strictEqual(requests.length, 1);
        yield* TestClock.setTime(3 * 60 * 60 * 1000);
        assert.deepStrictEqual(yield* directory.resolve(jazz.stationuuid), station);
        assert.strictEqual(requests[1]?.headers["if-none-match"], '"one"');
        assert.deepStrictEqual(yield* resolveOnce(jazz.stationuuid), station);
        assert.strictEqual(requests.length, 2);
      }),
    );

    test.effect("revalidates with the successful mirror and never sends its ETag to another", () =>
      Effect.gen(function* () {
        const answers = [
          new Response(null, { status: 503 }),
          new Response(body, { headers: { etag: '"fallback"' } }),
          new Response(null, { status: 503 }),
          valid(),
        ];

        const { open, requests } = yield* setup(() => answers.shift() ?? new Response(null));
        const directory = yield* open;
        yield* directory.search({});
        yield* TestClock.adjust("3 hours");
        yield* directory.search({});

        assert.deepStrictEqual(
          requests.map((request) => [
            new URL(request.url).hostname,
            request.headers["if-none-match"],
          ]),
          [
            ["de1.api.radio-browser.info", undefined],
            ["all.api.radio-browser.info", undefined],
            ["all.api.radio-browser.info", '"fallback"'],
            ["de1.api.radio-browser.info", undefined],
          ],
        );
      }),
    );

    test.effect("keeps the directory through cache eviction and an offline restart", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        let down = false;

        const { open, resolveOnce, dataDir, requests } = yield* setup(() =>
          down ? new Response(null, { status: 503 }) : valid(),
        );

        const station = yield* resolveOnce(jazz.stationuuid);

        down = true;
        yield* TestClock.adjust("25 hours");
        const artwork = path.join(dataDir, "artwork");
        yield* fs.makeDirectory(artwork);
        yield* fs.writeFileString(path.join(artwork, "poster.jpg"), "poster");
        const pruner = yield* CachePruner.make(CachePruner.cacheDirectories(dataDir, path), 0);

        assert.isAbove((yield* pruner.prune).removedFiles, 0);
        const restarted = yield* open;
        assert.deepStrictEqual(yield* restarted.search({ genre: "jazz" }), [station]);
        assert.strictEqual(requests.length, 3);
      }),
    );

    test.effect(
      "answers new queries from disk through outages and truncated refreshes, then recovers",
      () =>
        Effect.gen(function* () {
          let answer = valid;
          const { open, requests } = yield* setup(() => answer());
          yield* Effect.scoped(
            Effect.flatMap(open, (session) => session.search({ query: "Jazz" })),
          );
          yield* TestClock.adjust("25 hours");
          answer = offline;
          const restarted = yield* open;
          assert.deepStrictEqual(yield* restarted.facets({ facet: "codec", tag: "folk" }), [
            { value: "AAC", count: 1 },
          ]);
          assert.strictEqual(requests.length, 3);
          assert.isTrue(requests[2]?.url.startsWith("https://all.api.radio-browser.info/"));
          answer = () => new Response(body.slice(0, -2));
          assert.strictEqual((yield* (yield* open).resolve(folk.stationuuid)).name, folk.name);
          answer = () => new Response(JSON.stringify([jazz]));
          yield* TestClock.adjust("1 minute");
          assert.instanceOf(yield* restarted.resolve(folk.stationuuid).pipe(Effect.flip), NotFound);
        }),
    );

    test.effect("serves stale results while one slow refresh completes in the background", () =>
      Effect.gen(function* () {
        let slow = false;

        const { open, resolveOnce, requests, sent } = yield* setup(() =>
          slow
            ? Effect.succeed(new Response(JSON.stringify([jazz]))).pipe(Effect.delay("4 seconds"))
            : valid(),
        );

        const station = yield* resolveOnce(folk.stationuuid);

        slow = true;
        yield* TestClock.adjust("25 hours");

        const directory = yield* open;
        const pending = yield* directory.resolve(folk.stationuuid).pipe(Effect.forkScoped);
        yield* Queue.takeN(sent, 2);

        yield* TestClock.adjust("1 second");
        assert.deepStrictEqual(yield* Fiber.join(pending), station);
        yield* TestClock.adjust("3 seconds");
        assert.deepStrictEqual(yield* directory.search({ tag: "folk" }), []);
        assert.strictEqual(requests.length, 2);
      }),
    );

    test.effect("keeps stream addresses out of public station metadata", () =>
      Effect.gen(function* () {
        const rows = [
          { ...jazz, homepage: jazz.url_resolved, favicon: jazz.url },
          { ...folk, name: folk.url },
        ];

        const { open } = yield* setup(() => new Response(JSON.stringify(rows)));
        const results = yield* (yield* open).search({});

        assert.strictEqual(results.length, 1);
        assert.isNull(results[0]?.homepageUrl);
        assert.isNull(results[0].faviconUrl);
      }),
    );

    test.effect("accepts JSON whitespace before commas across a large response", () =>
      Effect.gen(function* () {
        const text =
          "[" + Array.from({ length: 300 }, () => JSON.stringify(folk)).join(" ,\n") + "]";

        const { open } = yield* setup(() => new Response(text));

        assert.strictEqual((yield* (yield* open).resolve(folk.stationuuid)).name, folk.name);
      }),
    );

    test.effect(
      "decodes delimiters in station names and UTF-8 characters split across chunks",
      () =>
        Effect.gen(function* () {
          const bytes = new TextEncoder().encode(
            JSON.stringify([jazz, { ...folk, name: 'Radio }, "München"' }]),
          );

          const { open } = yield* setup(
            () =>
              new Response(
                new ReadableStream({
                  start(controller) {
                    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
                    controller.close();
                  },
                }),
              ),
          );

          const station = yield* (yield* open).resolve(folk.stationuuid);
          assert.strictEqual(station.name, 'Radio }, "München"');
        }),
    );

    test.effect("refuses oversized compressed records and empty or overlong station lists", () =>
      Effect.gen(function* () {
        const oversized = JSON.stringify([{ ...jazz, name: "x".repeat(70_000) }]);
        const crowded = "[" + "null,".repeat(100_000) + JSON.stringify(jazz) + "]";

        for (const bad of [oversized, crowded, "[]"]) {
          const { open } = yield* setup(
            () => new Response(gzipSync(bad), { headers: { "content-encoding": "gzip" } }),
          );

          assert.instanceOf(yield* (yield* open).search({}).pipe(Effect.flip), Internal);
        }
      }),
    );

    test.effect("refuses redirects and unsolicited 304s without a usable snapshot", () =>
      Effect.gen(function* () {
        for (const status of [302, 304]) {
          const { open, requests } = yield* setup(
            () => new Response(null, { status, headers: { location: "http://127.0.0.1/" } }),
          );

          assert.instanceOf(yield* (yield* open).search({}).pipe(Effect.flip), Internal);
          assert.strictEqual(requests.length, 2);
          assert.isTrue(
            requests.every(({ url }) => new URL(url).hostname.endsWith(".api.radio-browser.info")),
          );
        }
      }),
    );

    test.effect("sends a single best-effort click to a mirror on play start", () =>
      Effect.gen(function* () {
        const { open, requests } = yield* setup(() => new Response(null, { status: 500 }));
        const directory = yield* open;
        yield* directory.reportClick("../other");
        yield* directory.reportClick(jazz.stationuuid);
        assert.deepStrictEqual(
          requests.map(({ url }) => url),
          [`https://de1.api.radio-browser.info/json/url/${jazz.stationuuid}`],
        );
      }),
    );

    test.effect(
      "completes a slow healthy transfer beyond 120s and serves prompt matches while streaming",
      () =>
        Effect.gen(function* () {
          const encoder = new TextEncoder();

          const chunks = [
            "[" + JSON.stringify(jazz) + ",",
            ...Array.from({ length: 24 }, () => JSON.stringify({ ...jazz, lastcheckok: 0 }) + ","),
            JSON.stringify(folk) + "]",
          ];

          let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
          let offlineNow = false;

          const { open, requests, sent } = yield* setup(() => {
            if (offlineNow) return offline();

            return new Response(
              new ReadableStream<Uint8Array>({
                start(streamController) {
                  controller = streamController;
                  streamController.enqueue(encoder.encode(chunks[0] ?? ""));
                },
              }),
            );
          });

          const directory = yield* open;
          const promptSearch = yield* directory.search({ query: "Jazz" }).pipe(Effect.forkScoped);
          yield* Queue.take(sent);

          yield* TestClock.adjust("3 seconds");
          const initial = yield* Fiber.join(promptSearch);
          assert.strictEqual(initial.length, 1);
          assert.strictEqual(initial[0]?.stationuuid, jazz.stationuuid);

          assert.strictEqual((yield* directory.resolve(jazz.stationuuid)).name, "Radio Jazz");
          assert.strictEqual(requests.length, 1);

          // Facets wait for the complete snapshot instead of returning partial counts.
          const countryFacets = yield* directory
            .facets({ facet: "country" })
            .pipe(Effect.forkScoped);

          // Disk snapshot must stay unwritten until the full catalog completes.
          offlineNow = true;
          assert.instanceOf(yield* (yield* open).search({}).pipe(Effect.flip), Internal);

          for (const piece of chunks.slice(1)) {
            yield* TestClock.adjust("5 seconds");
            controller?.enqueue(encoder.encode(piece));
          }

          controller?.close();
          yield* Effect.yieldNow;

          assert.deepStrictEqual(yield* Fiber.join(countryFacets), [{ value: "DE", count: 2 }]);
          assert.strictEqual((yield* directory.resolve(folk.stationuuid)).name, folk.name);
          assert.strictEqual((yield* (yield* open).resolve(folk.stationuuid)).name, folk.name);
        }),
    );

    test.effect(
      "fails over promptly when a mirror stalls mid-transfer without saving partial data",
      () =>
        Effect.gen(function* () {
          const encoder = new TextEncoder();
          let attempt = 0;

          const { open, requests, sent } = yield* setup(() => {
            attempt += 1;

            if (attempt === 1) {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(streamController) {
                    streamController.enqueue(encoder.encode("[" + JSON.stringify(jazz) + ","));
                  },
                }),
              );
            }

            return valid();
          });

          const directory = yield* open;
          const lookup = yield* directory.resolve(folk.stationuuid).pipe(Effect.forkScoped);
          yield* Queue.take(sent);

          yield* TestClock.adjust("10 seconds");
          yield* Queue.take(sent);
          assert.strictEqual((yield* Fiber.join(lookup)).name, folk.name);
          assert.strictEqual(requests.length, 2);
        }),
    );

    test.effect("bounds a slow-drip mirror at the per-mirror cap and fails over cleanly", () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        let attempt = 0;
        let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
        const cancelled = yield* Queue.unbounded<void>();

        const { open, requests, sent } = yield* setup(() => {
          attempt += 1;

          if (attempt === 1) {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(streamController) {
                  controller = streamController;
                  streamController.enqueue(encoder.encode("[" + JSON.stringify(jazz) + ","));
                },
                cancel() {
                  Queue.offerUnsafe(cancelled, undefined);
                },
              }),
            );
          }

          return new Response(JSON.stringify([folk]));
        });

        const directory = yield* open;
        const lookup = yield* directory.resolve(folk.stationuuid).pipe(Effect.forkScoped);
        yield* Queue.take(sent);

        for (let step = 0; step < 38; step++) {
          if ((yield* Queue.size(cancelled)) > 0) break;
          yield* TestClock.adjust("8 seconds");

          if ((yield* Queue.size(cancelled)) === 0) {
            controller?.enqueue(encoder.encode(JSON.stringify({ ...jazz, lastcheckok: 0 }) + ","));
          }
        }

        assert.isAbove(yield* Queue.size(cancelled), 0);
        assert.strictEqual((yield* Fiber.join(lookup)).name, folk.name);
        assert.strictEqual(requests.length, 2);
      }),
    );

    test.effect(
      "clears in-flight cold results when every mirror fails after streaming partial rows",
      () =>
        Effect.gen(function* () {
          const encoder = new TextEncoder();
          let attempt = 0;

          const { open, requests, sent } = yield* setup(() => {
            attempt += 1;

            if (attempt === 1) {
              return new Response(
                new ReadableStream<Uint8Array>({
                  start(streamController) {
                    streamController.enqueue(encoder.encode("[" + JSON.stringify(jazz) + ","));
                  },
                }),
              );
            }

            return offline();
          });

          const directory = yield* open;

          const missing = yield* directory
            .resolve(folk.stationuuid)
            .pipe(Effect.flip, Effect.forkScoped);

          yield* Queue.take(sent);

          yield* TestClock.adjust("10 seconds");
          yield* Queue.take(sent);
          assert.instanceOf(yield* Fiber.join(missing), Internal);
          assert.strictEqual(requests.length, 2);
          assert.instanceOf(yield* directory.resolve(jazz.stationuuid).pipe(Effect.flip), Internal);
        }),
    );

    test.effect("drops partial rows from a failed mirror before its replacement answers", () =>
      Effect.gen(function* () {
        const encoder = new TextEncoder();
        let attempt = 0;

        const { open, sent } = yield* setup(() => {
          attempt += 1;

          if (attempt === 1) {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(streamController) {
                  streamController.enqueue(encoder.encode("[" + JSON.stringify(jazz) + ","));
                },
              }),
            );
          }

          return Effect.succeed(new Response(JSON.stringify([folk]))).pipe(
            Effect.delay("4 seconds"),
          );
        });

        const directory = yield* open;
        const first = yield* directory.resolve(folk.stationuuid).pipe(Effect.forkScoped);
        yield* Queue.take(sent);

        // Stall mirror 1 so failover starts mirror 2, which is still pending for 4 seconds.
        yield* TestClock.adjust("10 seconds");
        yield* Queue.take(sent);

        const staleLookup = yield* directory
          .resolve(jazz.stationuuid)
          .pipe(Effect.flip, Effect.forkScoped);

        yield* TestClock.adjust("4 seconds");
        assert.strictEqual((yield* Fiber.join(first)).name, folk.name);
        assert.instanceOf(yield* Fiber.join(staleLookup), NotFound);
      }),
    );

    test.effect(
      "flushes pending cold progress on a timer and waits for full explicitly paginated pages",
      () =>
        Effect.gen(function* () {
          const encoder = new TextEncoder();
          let controller: ReadableStreamDefaultController<Uint8Array> | undefined;

          const { open, sent } = yield* setup(
            () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  start(streamController) {
                    controller = streamController;
                    streamController.enqueue(encoder.encode("[" + JSON.stringify(jazz) + ","));
                  },
                }),
              ),
          );

          const directory = yield* open;
          const folkSearch = yield* directory.search({ query: "folk" }).pipe(Effect.forkScoped);
          const pagedSearch = yield* directory.search({ limit: 2 }).pipe(Effect.forkScoped);
          yield* Queue.take(sent);

          // Deliver folk 100ms after jazz, inside the 500ms publication interval, with no further chunk.
          yield* TestClock.adjust("100 millis");
          controller?.enqueue(encoder.encode(JSON.stringify(folk) + ","));

          // The timer flushes folk at 500ms so both searches observe it at the 3s prompt window.
          yield* TestClock.adjust("2900 millis");
          const promptFolk = yield* Fiber.join(folkSearch);
          assert.strictEqual(promptFolk.length, 1);
          assert.strictEqual(promptFolk[0]?.stationuuid, folk.stationuuid);

          const fullPage = yield* Fiber.join(pagedSearch);
          assert.strictEqual(fullPage.length, 2);

          // Explicit limit: 3 cannot truncate at 2 while the stream is still open; it waits for completion.
          const threePage = yield* directory.search({ limit: 3 }).pipe(Effect.forkScoped);
          yield* TestClock.adjust("1 second");
          controller?.enqueue(encoder.encode("null]"));
          controller?.close();

          assert.strictEqual((yield* Fiber.join(threePage)).length, 2);
        }),
    );
  });
  it("refuses every mixed, private, mapped, empty or failed DNS result at socket lookup", () => {
    const safe = ["1.1.1.1", "2606:4700:4700::1111"];
    assert.isTrue(connect(safe));
    assert.isFalse(connect([]));
    assert.isFalse(connect(safe, new Error("DNS failure")));

    for (const bad of [
      "127.0.0.1",
      "10.1.2.3",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.42.3",
      "100.64.0.1",
      "168.63.129.16",
      "::1",
      "2606:4700:4700::1111%1",
      "fd00::1",
      "fe80::1",
      "::ffff:1.1.1.1",
      "::ffff:a9fe:a9fe",
      "invalid",
    ]) {
      assert.isFalse(connect([...safe, bad]), bad);
    }
  });
  it("drops station links to special address literals", () => {
    assert.strictEqual(stationUrl("https://1.1.1.1/"), "https://1.1.1.1/");

    for (const url of [
      "http://168.63.129.16/",
      "http://10.0.0.1/",
      "http://192.168.1.1/",
      "http://[fd00::1]/",
    ]) {
      assert.isNull(stationUrl(url), url);
    }
  });
});
