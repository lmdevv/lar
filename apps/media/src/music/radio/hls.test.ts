import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Redacted, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";

import * as Hls from "./hls.ts";
import * as Source from "./source.ts";
import { RadioError } from "./source.ts";

const station = "https://original.test/listen";

const master = "https://radio.test/music/live.m3u8?auth=secret";

const alice = Redacted.make("alice+ticket");

const bob = Redacted.make("bob+ticket");

const playlist = (text: string, url = master): Source.Source => ({
  url,
  contentType: "application/vnd.apple.mpegurl",
  metaint: null,
  body: Stream.make(Buffer.from("#EXTM3U\n"), Buffer.from(text)),
});

const fixture = (
  open: Source.Interface["open"] = () => Effect.fail(new RadioError({ reason: "dead" })),
) =>
  Hls.make.pipe(
    Effect.provideService(Source.Service, {
      open,
      validate: (url) =>
        new URL(url).hostname === "radio.test"
          ? Effect.void
          : Effect.fail(new RadioError({ reason: "blocked" })),
    }),
  );

const textOf = (payload: Hls.Payload): string => Buffer.from(payload.bytes).toString("utf8");

const linkOf = (payload: Hls.Payload, index = 0): string => {
  const ids = Array.from(
    textOf(payload).matchAll(/\/media\/radio\/(?:one|two)\/hls\/([a-f0-9]{64})\?ticket=/gu),
  );

  assert.isDefined(ids[index]?.[1]);

  return ids[index][1];
};

const media =
  '#EXT-X-TARGETDURATION:5\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.9,\nchunk.m4s?auth=secret\n';

describe("HLS radio", () => {
  it.effect(
    "rewrites relative renditions, variants, maps and segments with the requesting listener's ticket",
    () =>
      Effect.gen(function* () {
        const opens: Array<string> = [];

        const hls = yield* fixture((url, mode) => {
          opens.push(`${mode} ${url}`);

          return Effect.succeed(
            mode === "manifest"
              ? playlist(media, "https://radio.test/redirect/index.m3u8")
              : {
                  url,
                  contentType: "audio/mp4",
                  metaint: null,
                  body: Stream.make(Buffer.from("audio")),
                },
          );
        });

        const root = yield* hls.root(
          "one",
          station,
          playlist(
            [
              '#EXT-X-MEDIA:TYPE=AUDIO,URI="alt.m3u8?auth=secret",NAME="Radio",GROUP-ID="audio"',
              '#EXT-X-STREAM-INF:BANDWIDTH=128000,CODECS="mp4a.40.2",AUDIO="audio"',
              "stream.m3u8",
            ].join("\n"),
          ),
          alice,
        );

        assert.notInclude(textOf(root), "secret");
        assert.include(textOf(root), 'URI="/media/radio/one/hls/');
        assert.include(textOf(root), "ticket=alice%2Bticket");
        assert.notEqual(linkOf(root), linkOf(root, 1));

        const listen = (ticket: Redacted.Redacted) =>
          hls.child("one", station, linkOf(root, 1), ticket);

        const [first, second] = yield* Effect.all([listen(alice), listen(bob)], { concurrency: 2 });

        assert.include(textOf(first), 'EXT-X-MAP:URI="/media/radio/one/hls/');
        assert.include(textOf(first), "ticket=alice%2Bticket");
        assert.include(textOf(second), "ticket=bob%2Bticket");
        assert.notInclude(textOf(second), "alice");
        assert.notInclude(textOf(second), "secret");
        assert.notInclude(textOf(second), "radio.test");

        const init = yield* hls.child("one", station, linkOf(first), alice);
        const segment = yield* hls.child("one", station, linkOf(first, 1), alice);
        const shared = yield* hls.child("one", station, linkOf(second, 1), bob);

        assert.equal(init.contentType, "audio/mp4");
        assert.equal(textOf(segment), "audio");
        assert.equal(textOf(shared), "audio");
        assert.deepStrictEqual(opens, [
          "manifest https://radio.test/music/stream.m3u8",
          "segment https://radio.test/redirect/init.mp4",
          "segment https://radio.test/redirect/chunk.m4s?auth=secret",
        ]);

        yield* TestClock.adjust("2 seconds");
        yield* listen(bob);

        assert.lengthOf(opens, 4);
      }),
  );

  it.effect(
    "keeps another station's segment and links through a busy station's playlist churn",
    () =>
      Effect.gen(function* () {
        const opens: Array<string> = [];

        const hls = yield* fixture((url) => {
          opens.push(url);

          return Effect.succeed({
            url,
            contentType: "audio/aac",
            metaint: null,
            body: Stream.make(Buffer.from("audio")),
          });
        });

        const root = yield* hls.root("one", station, playlist(media), alice);
        const id = linkOf(root, 1);
        yield* hls.child("one", station, id, alice);

        for (let batch = 0; batch < 16; batch++) {
          const lines = Array.from(
            { length: 256 },
            (_, index) => "#EXTINF:5,\n" + String(batch) + "-" + String(index) + ".aac",
          );

          const other = yield* hls.root("two", station, playlist(lines.join("\n")), bob);
          const link = linkOf(other, 0);
          yield* hls.child("two", station, link, bob);
        }

        const segment = yield* hls.child("one", station, id, alice);
        assert.equal(textOf(segment), "audio");
        assert.lengthOf(opens, 17);
      }),
  );

  it.effect("releases the HLS cache when the last listener leaves", () =>
    Effect.gen(function* () {
      const hls = yield* fixture((url) =>
        Effect.succeed({
          url,
          contentType: "audio/aac",
          metaint: null,
          body: Stream.make(Buffer.from("audio")),
        }),
      );

      const first = yield* Scope.make();
      const last = yield* Scope.make();
      yield* Scope.provide(hls.hold("one"), first);
      yield* Scope.provide(hls.hold("one"), last);

      const root = yield* Effect.scoped(hls.root("one", station, playlist(media), alice));
      const segment = Effect.scoped(hls.child("one", station, linkOf(root, 1), bob));

      yield* Scope.close(first, Exit.void);
      assert.equal(textOf(yield* segment), "audio");
      yield* Scope.close(last, Exit.void);
      assert.equal((yield* Effect.flip(segment)).reason, "gone");
    }),
  );

  it.effect("evicts older large segments once cached audio exceeds four MiB", () =>
    Effect.gen(function* () {
      const opens: Array<string> = [];

      const hls = yield* fixture((url) => {
        opens.push(url);

        return Effect.succeed({
          url,
          contentType: "audio/aac",
          metaint: null,
          body: Stream.make(new Uint8Array(3 * 1024 * 1024)),
        });
      });

      const root = yield* hls.root("one", station, playlist(media), alice);

      for (const index of [0, 1, 1, 0]) {
        yield* hls.child("one", station, linkOf(root, index), alice);
      }

      assert.lengthOf(opens, 3);
    }),
  );

  it.effect("requires variants to lead to media and bounds validation time", () =>
    Effect.gen(function* () {
      const recursive = playlist("#EXT-X-STREAM-INF:BANDWIDTH=128000\nloop.m3u8");
      const hls = yield* fixture(() => Effect.succeed(recursive));
      const root = yield* hls.root("one", station, recursive, alice);

      assert.equal(
        (yield* Effect.flip(hls.child("one", station, linkOf(root), alice))).reason,
        "invalid-playlist",
      );

      const stalled = yield* Hls.make.pipe(
        Effect.provideService(Source.Service, {
          open: () => Effect.never,
          validate: () => Effect.never,
        }),
      );

      const request = yield* stalled
        .root("one", station, playlist(media), alice)
        .pipe(Effect.flip, Effect.forkScoped);

      yield* TestClock.adjust("15 seconds");
      assert.equal((yield* Fiber.join(request)).reason, "timeout");
    }),
  );

  it.effect("rejects unknown, stale and cross-station IDs without a fetch", () =>
    Effect.gen(function* () {
      const hls = yield* fixture();
      const root = yield* hls.root("one", station, playlist(media), alice);
      const id = linkOf(root);

      for (const [stationId, url, key] of [
        ["two", station, id],
        ["one", master, id],
        ["one", station, "https://radio.test/fake"],
      ] as const) {
        assert.equal((yield* Effect.flip(hls.child(stationId, url, key, alice))).reason, "gone");
      }

      yield* TestClock.adjust("2 minutes");
      assert.equal((yield* Effect.flip(hls.child("one", station, id, alice))).reason, "gone");
    }),
  );

  it.effect(
    "checks every link and rejects ambiguous URI attributes, unsupported tags, DRM and oversized playlists",
    () =>
      Effect.gen(function* () {
        const hls = yield* fixture();

        for (const [extra, expected] of [
          ["#EXTINF:2,\nhttp://169.254.169.254/metadata", "blocked"],
          ['#EXT-X-MEDIA:TYPE=AUDIO,URI="http://localhost"', "blocked"],
          ['#EXT-X-MAP:URI="http://127.0.0.1"', "blocked"],
          ['#EXT-X-MAP:URI="one",URI="two"', "invalid-playlist"],
          ['#EXT-X-MAP:URI="one"suffix', "invalid-playlist"],
          ['#EXT-X-PRELOAD-HINT:TYPE=PART,URI="two"', "unsupported"],
          ['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"', "drm"],
          ["#EXTINF:3,", "invalid-playlist"],
          ["#EXTINF:3,\ns.ts\n".repeat(257), "invalid-playlist"],
          ["x".repeat(256 * 1024), "invalid-playlist"],
        ] as const) {
          const error = yield* Effect.flip(
            hls.root("one", station, playlist(media + extra), alice),
          );

          assert.equal(error.reason, expected);
        }
      }),
  );

  it.effect(
    "rejects oversized chunks and playlists disguised as segments without caching failures",
    () =>
      Effect.gen(function* () {
        const attempts = [
          Stream.make(new Uint8Array(4 * 1024 * 1024), new Uint8Array([1])),
          Stream.make(Buffer.from("#EXT"), Buffer.from("M3U\nhttp://127.0.0.1/")),
        ];

        const hls = yield* fixture((url) =>
          Effect.succeed({
            url,
            metaint: null,
            contentType: "audio/aac",
            body: attempts.shift() ?? Stream.make(Buffer.from("aac")),
          }),
        );

        const root = yield* hls.root("one", station, playlist(media), alice);
        const chunk = hls.child("one", station, linkOf(root, 1), alice);

        assert.equal((yield* Effect.flip(chunk)).reason, "invalid-playlist");
        assert.equal((yield* Effect.flip(chunk)).reason, "invalid-playlist");
        assert.equal(textOf(yield* chunk), "aac");
      }),
  );
});
