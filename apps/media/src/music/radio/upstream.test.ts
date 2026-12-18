import { createServer } from "node:http";

import { assert, describe, it as test, layer } from "@effect/vitest";
import { Effect, Fiber, Predicate, Redacted, Stream, Tracer } from "effect";
import { TestClock } from "effect/testing";

import * as Feeds from "./feeds.ts";
import * as Hls from "./hls.ts";
import { readBounded } from "./playlists.ts";

import { publicTarget } from "./public-target.ts";
import { Service } from "./source.ts";
import { localUpstream } from "./testing.ts";
import { layer as production } from "./upstream.ts";

const resolveAlias = async () => [{ address: "8.8.8.8", family: 4 }];

const liveM3u8 = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\na.ts\n";

const fixture = Effect.gen(function* () {
  const requests: Array<string> = [];

  const server = createServer((request, response) => {
    const path = request.url ?? "";
    requests.push(path);

    const redirect = (location: string) => response.writeHead(302, { location }).end();

    const serve = (mime: string, text: string) =>
      response.writeHead(200, { "content-type": mime }).end(text);

    switch (path) {
      case "/start":
        return redirect("/next");
      case "/next":
        return redirect("lists/station.m3u");
      case "/lists/station.m3u":
        return serve("audio/x-mpegurl", "#EXTM3U\n#EXTINF:-1,Radio\nstation.pls");
      case "/lists/station.pls":
        return serve(
          "audio/x-scpls",
          "[playlist]\r\nFile1=station.asx\r\nTitle1=Radio\r\nFile2=/backup",
        );
      case "/lists/station.asx":
        return serve(
          "application/xml",
          '<ASX><ENTRY><REF HREF="../ice?x=1&amp;y=2"/></ENTRY></ASX>',
        );
      case "/ice?x=1&y=2": {
        if (request.headers["icy-metadata"] !== "1") return response.writeHead(400).end();

        return response
          .writeHead(200, { "content-type": "Audio/AACP; charset=utf-8", "icy-metaint": "3" })
          .end("abc\x00");
      }

      case "/nope":
        return redirect("/private");
      case "/private":
        return redirect(
          "http://127.0.0.1:" + new URL("http://" + request.headers.host).port + "/secret",
        );
      case "/auth":
        return redirect("http://user:secret@station.test/stream?token=test");
      case "/loop":
        return redirect("/loop");
      case "/bad.m3u":
        return serve("text/plain", "/backup\nhttp://169.254.169.254/latest/meta-data");
      case "/bad.pls":
        return serve("audio/x-scpls", "[playlist]\nFile1=/backup\nFILE2=http://10.8.0.2/");
      case "/bad.asx":
        return serve(
          "application/xml",
          '<ASX><ENTRY><REF HREF="/backup"/><REF HREF="http://[::ffff:7f00:1]"/></ENTRY></ASX>',
        );
      case "/bad-dns.m3u":
        return serve("text/plain", "/backup\nhttp://unknown.test/ice");
      case "/big.m3u":
        return serve("text/plain", "/backup\n#" + "x".repeat(256 * 1024));
      case "/many.m3u":
        return serve("text/plain", "/backup\n".repeat(65));
      case "/bad-xml.asx":
        return serve("application/xml", '<!DOCTYPE foo><ASX><REF HREF="/backup"/></ASX>');
      case "/manifest":
        return serve("application/x-mpegURL", liveM3u8);
      case "/split": {
        response.writeHead(200, { "content-type": "audio/mpeg" });
        response.write(Buffer.from([0xef]));

        return setImmediate(() =>
          response.end(Buffer.concat([Buffer.from([0xbb, 0xbf]), Buffer.from("  " + liveM3u8)])),
        );
      }

      case "/icy-disguised":
        return response
          .writeHead(200, { "content-type": "audio/mpeg", "icy-metaint": "1" })
          .end(liveM3u8.split("").join("\x00"));
      case "/spoof-pls":
        return serve("audio/mpeg", "[playlist]\nFile1=http://127.0.0.1/?key=secret");
      case "/spoof-asx":
        return serve("audio/mpeg", '<asx><entry><ref href="http://10.1.2.3/"/></entry></asx>');
      case "/spoof-m3u":
        return serve("audio/mpeg", "http://169.254.169.254/latest/meta-data");
      case "/disguised":
        return serve("audio/mpeg", liveM3u8);
      case "/aac":
        return serve("audio/aac", "abc");
      case "/ogg":
        return serve("audio/ogg", "OggS");
      case "/geo":
        return response.writeHead(451).end();
      case "/unauthorized":
        return response.writeHead(401).end();
      case "/timeout":
        return response.writeHead(504).end();
      default:
        return response.writeHead(404).end();
    }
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
    return yield* Effect.die("Radio fixture failed to bind");

  return { base: "http://station.test:" + String(address.port), requests };
});

describe("radio upstream", () => {
  layer(production([]))((it) => {
    it.effect("refuses special addresses, non-HTTP schemes and credentials before dialing", () =>
      Effect.gen(function* () {
        const service = yield* Service;

        for (const url of [
          "http://127.0.0.1/",
          "http://localhost",
          "http://0/",
          "http://2130706433",
          "http://0x7f000001",
          "http://10.0.0.8/",
          "http://172.31.255.255/",
          "http://192.168.255.255/",
          "http://169.254.169.254/",
          "http://168.63.129.16/",
          "http://100.64.0.0/",
          "http://100.127.255.255/",
          "http://[::1]/",
          "http://[::ffff:8.8.8.8]/",
          "http://[::ffff:127.0.0.1]/",
          "http://[fe80::1]/",
          "http://[fc00::1]/",
          "http://[fd00:ec2::254]/",
          "http://[64:ff9b::7f00:1]/",
          "http://metadata.google.internal./",
          "http://metadata.goog/",
          "http://user:secret@8.8.8.8/path",
          "file:///etc/passwd",
          "ftp://8.8.8.8/",
          "not a URL",
        ]) {
          const error = yield* Effect.flip(service.validate(url));
          assert.strictEqual(error.reason, "blocked", url);
          assert.notInclude(String(error), "secret");
        }

        for (const url of [
          "https://8.8.8.8/",
          "http://[2606:4700:4700::1111]/",
          "http://100.128.0.1/",
        ])
          yield* service.validate(url);
      }),
    );
  });

  test.effect(
    "rejects a missing, malformed, mixed or private DNS answer and pins public answers",
    () =>
      Effect.gen(function* () {
        const publicIp = { address: "8.8.8.8", family: 4 };
        const privateIp = { address: "192.168.0.1", family: 4 };
        const url = "https://station.test/ice";

        for (const answers of [
          [],
          [publicIp, privateIp],
          [privateIp],
          [{ address: "::ffff:127.0.0.1", family: 6 }],
          [{ address: "wrong", family: 4 }],
        ]) {
          const error = yield* Effect.flip(publicTarget(async () => answers, url));
          assert.strictEqual(error.reason, "blocked");
        }

        const failed = yield* Effect.flip(
          publicTarget(async () => {
            throw new Error("DNS failure");
          }, url),
        );

        assert.strictEqual(failed.reason, "blocked");

        let rebound = false;
        const resolve = async () => (rebound ? [privateIp] : [publicIp]);
        const target = yield* publicTarget(resolve, url);
        rebound = true;

        const addresses = yield* Effect.callback((resume) => {
          target.lookup("station.test", { all: true }, (error, values) => {
            if (error !== null) return resume(Effect.die(error));
            resume(Effect.succeed(values));
          });
        });

        assert.deepStrictEqual(addresses, [publicIp]);
        assert.strictEqual((yield* Effect.flip(publicTarget(resolve, url))).reason, "blocked");
      }),
  );

  test.effect("blocks public aliases of the install's Convex API and site", () =>
    Effect.gen(function* () {
      for (const setting of ["CONVEX_URL", "CONVEX_SITE_URL"]) {
        const previous = process.env[setting];

        yield* Effect.acquireUseRelease(
          Effect.sync(() => {
            process.env[setting] = "https://backend.test:3211";
          }),
          () =>
            Effect.gen(function* () {
              for (const host of ["backend.test", "alias.test", "8.8.8.8"]) {
                const error = yield* Effect.flip(
                  publicTarget(resolveAlias, "https://" + host + ":3211"),
                );

                assert.strictEqual(error.reason, "blocked");
              }
            }),
          () =>
            Effect.sync(() => {
              if (previous === undefined) delete process.env[setting];
              else process.env[setting] = previous;
            }),
        );
      }
    }),
  );

  test.effect("blocks the household and guest origins including public DNS aliases", () =>
    Effect.gen(function* () {
      for (const name of ["household.test", "guest.test"]) {
        for (const host of [name, "alias.test", "8.8.8.8"]) {
          const error = yield* Effect.flip(
            publicTarget(resolveAlias, "https://" + host, ["https://" + name]),
          );

          assert.strictEqual(error.reason, "blocked");
        }
      }
    }),
  );

  test.effect("times out a stalled playlist even if the source never ends", () =>
    Effect.gen(function* () {
      const body = Stream.make(Buffer.from("#EXTM3U")).pipe(Stream.concat(Stream.never));

      const request = yield* readBounded(
        { url: "https://station.test", metaint: null, contentType: "audio/mpegurl", body },
        1024,
      ).pipe(Effect.flip, Effect.forkChild);

      yield* TestClock.adjust("15 seconds");
      assert.strictEqual((yield* Fiber.join(request)).reason, "timeout");
    }),
  );

  layer(localUpstream, { excludeTestServices: true })((it) => {
    it.effect(
      "resolves chained redirects and relative M3U, PLS and ASX links with ICY negotiation",
      () =>
        Effect.gen(function* () {
          const { base, requests } = yield* fixture;
          const service = yield* Service;
          const result = yield* service.open(base + "/start", "station");
          assert.strictEqual(result.url, base + "/ice?x=1&y=2");
          assert.strictEqual(result.metaint, 3);
          assert.strictEqual(result.contentType, "audio/aac");
          assert.strictEqual(
            Buffer.concat(yield* Stream.runCollect(result.body)).toString(),
            "abc\x00",
          );
          assert.deepStrictEqual(requests, [
            "/start",
            "/next",
            "/lists/station.m3u",
            "/lists/station.pls",
            "/lists/station.asx",
            "/ice?x=1&y=2",
          ]);
        }),
    );

    it.effect("keeps query tokens and redirect credentials out of HTTP spans", () =>
      Effect.gen(function* () {
        const { base } = yield* fixture;
        const service = yield* Service;
        const spans: Array<Tracer.NativeSpan> = [];

        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            spans.push(span);

            return span;
          },
        });

        for (const path of ["/auth", "/missing?token=secret"]) {
          yield* service.open(base + path, "station").pipe(Effect.flip, Effect.withTracer(tracer));
        }

        assert.isTrue(spans.some((span) => span.name === "Radio.open"));

        for (const span of spans) {
          assert.notInclude(JSON.stringify([span.name, ...span.attributes]), "secret");
        }
      }),
    );

    it.effect("rejects redirects and unused playlist entries before opening any destination", () =>
      Effect.gen(function* () {
        const { base, requests } = yield* fixture;
        const service = yield* Service;

        for (const path of ["/nope", "/auth", "/bad.m3u", "/bad.pls", "/bad.asx", "/bad-dns.m3u"]) {
          const error = yield* Effect.flip(Effect.scoped(service.open(base + path, "station")));
          assert.strictEqual(error.reason, "blocked", path);
          assert.notInclude(JSON.stringify(error), "secret");
        }

        assert.deepStrictEqual(requests, [
          "/nope",
          "/private",
          "/auth",
          "/bad.m3u",
          "/bad.pls",
          "/bad.asx",
          "/bad-dns.m3u",
        ]);
      }),
    );

    it.effect(
      "bounds loops, bytes and entries, rejects XML declarations with DTDs and classifies refusals",
      () =>
        Effect.gen(function* () {
          const { base, requests } = yield* fixture;
          const service = yield* Service;

          for (const [path, reason] of [
            ["/loop", "invalid-playlist"],
            ["/big.m3u", "invalid-playlist"],
            ["/many.m3u", "invalid-playlist"],
            ["/bad-xml.asx", "invalid-playlist"],
            ["/geo", "geo-blocked"],
            ["/unauthorized", "blocked"],
            ["/timeout", "timeout"],
            ["/missing", "dead"],
            ["/ogg", "unsupported"],
            ["/icy-disguised", "unsupported"],
            ["/spoof-pls", "unsupported"],
            ["/spoof-asx", "unsupported"],
            ["/spoof-m3u", "unsupported"],
          ] as const) {
            const error = yield* Effect.flip(Effect.scoped(service.open(base + path, "station")));
            assert.strictEqual(error.reason, reason, path);
          }

          assert.strictEqual(requests.filter((path) => path === "/loop").length, 7);
          assert.notInclude(requests, "/backup");
        }),
    );

    it.effect(
      "serves overlapping root playlist requests from one upstream with separate tickets",
      () =>
        Effect.gen(function* () {
          const { base, requests } = yield* fixture;
          const feeds = yield* Feeds.make;
          const hls = yield* Hls.make;
          const url = base + "/manifest";

          const render = Effect.fnUntraced(function* (ticket: string) {
            const feed = yield* feeds.listen("station", url, "stream");

            if (feed.kind !== "hls") return assert.fail("Expected a manifest");

            const response = yield* hls.root("station", url, feed.manifest, Redacted.make(ticket));

            return Buffer.from(response.bytes).toString();
          });

          const [first, second] = yield* Effect.all([render("alice"), render("bob")], {
            concurrency: 2,
          });

          assert.include(first, "?ticket=alice");
          assert.include(second, "?ticket=bob");
          assert.notInclude(second, "alice");
          assert.deepStrictEqual(requests, ["/manifest"]);
        }),
    );

    it.effect("keeps HLS manifests for rewriting and enforces policy on child requests", () =>
      Effect.gen(function* () {
        const { base } = yield* fixture;
        const service = yield* Service;

        for (const path of ["/manifest", "/disguised", "/split"]) {
          const source = yield* service.open(base + path, "station");
          assert.strictEqual(source.contentType, "application/vnd.apple.mpegurl");
          assert.strictEqual(
            Buffer.concat(yield* Stream.runCollect(source.body))
              .toString()
              .trimStart(),
            liveM3u8,
          );
        }

        for (const mode of ["segment", "manifest"] as const) {
          const error = yield* Effect.flip(service.open(base + "/private", mode));
          assert.strictEqual(error.reason, "blocked");
        }

        for (const path of ["/spoof-pls", "/spoof-asx", "/spoof-m3u", "/disguised"]) {
          const error = yield* Effect.flip(service.open(base + path, "segment"));
          assert.strictEqual(error.reason, "unsupported", path);
        }

        const segment = yield* service.open(base + "/aac", "segment");
        assert.strictEqual(segment.contentType, "audio/aac");
        assert.strictEqual(Buffer.concat(yield* Stream.runCollect(segment.body)).toString(), "abc");
        assert.strictEqual(
          (yield* Effect.flip(service.open(base + "/manifest", "segment"))).reason,
          "unsupported",
        );
      }),
    );
  });
});
