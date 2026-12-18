import { assert, describe, it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Option, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";

import * as Feeds from "./feeds.ts";
import * as Source from "./source.ts";
import { RadioError } from "./source.ts";

const url = "https://radio.example/live";

const feedsWith = (open: Source.Interface["open"]) =>
  Effect.provideService(Feeds.make, Source.Service, { open, validate: () => Effect.void });

const bodyOf = (feed: Feeds.Feed) => {
  if (feed.kind === "hls") return assert.fail("expected a continuous response");

  return feed.body;
};

const firstChunk = (feed: Feeds.Feed) =>
  bodyOf(feed).pipe(Stream.runHead, Effect.map(Option.getOrThrow));

describe("radio feeds", () => {
  it.effect("shares audio and the latest title until the last listener leaves", () =>
    Effect.gen(function* () {
      const opens: Array<string> = [];
      const closes: Array<string> = [];
      const block = Buffer.alloc(32);

      block.write("StreamTitle='A\ndata: B';");

      const feeds = yield* feedsWith((target) =>
        Effect.gen(function* () {
          opens.push(target);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closes.push(target);
            }),
          );

          const bytes = Buffer.concat([Buffer.from("abcd"), Buffer.of(2), block]);

          return {
            url: target,
            contentType: "audio/mpeg",
            metaint: 4,
            body: Stream.make(bytes).pipe(Stream.concat(Stream.never)),
          };
        }),
      );

      const a = yield* Scope.make();
      const b = yield* Scope.make();

      const [one, two] = yield* Effect.all(
        [
          Scope.provide(feeds.listen("station", url, "stream"), a),
          Scope.provide(feeds.listen("station", url, "stream"), b),
        ],
        { concurrency: "unbounded" },
      );

      assert.strictEqual(Buffer.from(yield* firstChunk(one)).toString(), "abcd");
      yield* Scope.close(a, Exit.void);
      assert.deepStrictEqual(closes, []);
      assert.strictEqual(Buffer.from(yield* firstChunk(two)).toString(), "abcd");

      const late = yield* Scope.provide(feeds.listen("station", url, "metadata"), b);

      const event = yield* bodyOf(late).pipe(
        Stream.map((bytes) => Buffer.from(bytes).toString()),
        Stream.filter((text) => text.startsWith("data: ")),
        Stream.runHead,
      );

      assert.deepStrictEqual(event, Option.some('data: {"title":"A\\ndata: B"}\n\n'));
      assert.deepStrictEqual(opens, [url]);
      yield* Scope.close(b, Exit.void);
      assert.deepStrictEqual(closes, [url]);
    }),
  );

  it.effect("skips lagged audio without stalling a station and isolates URL changes", () =>
    Effect.gen(function* () {
      const listening = yield* Deferred.make<void>();
      const played = yield* Deferred.make<void>();
      const burst = Array.from({ length: 100 }, (_, i) => Buffer.of(i + 1));

      const live = Stream.make(Buffer.of(0)).pipe(
        Stream.concat(Stream.fromEffectDrain(Deferred.await(listening))),
        Stream.concat(Stream.fromIterable(burst)),
        Stream.concat(Stream.fromEffectDrain(Deferred.succeed(played, undefined))),
        Stream.concat(Stream.never),
      );

      const feeds = yield* feedsWith((target) =>
        Effect.succeed({
          url: target,
          contentType: "audio/aac",
          metaint: null,
          body: target === url ? live : Stream.make(Buffer.of(101)),
        }),
      );

      const slow = yield* feeds.listen("station", url, "stream");

      const [initial, recent] = yield* bodyOf(slow).pipe(
        Stream.tap(() =>
          Deferred.succeed(listening, undefined).pipe(Effect.andThen(Deferred.await(played))),
        ),
        Stream.take(2),
        Stream.runCollect,
      );

      assert.strictEqual(initial?.[0], 0);
      assert.isAtLeast(recent?.[0] ?? 0, 60);
      const updated = yield* feeds.listen("station", "https://radio.example/new", "stream");

      assert.strictEqual((yield* firstChunk(updated))[0], 101);
    }),
  );

  it.effect("reconnects after 500ms, 1s, 2s and cancels pending retries on disconnect", () =>
    Effect.gen(function* () {
      let attempts = 0;

      const feeds = yield* feedsWith(() =>
        Effect.suspend(() => {
          attempts += 1;

          if (attempts === 2 || attempts === 3)
            return Effect.fail(new RadioError({ reason: "timeout" }));

          return Effect.succeed({
            url,
            contentType: "audio/mpeg",
            metaint: 1,
            body: Stream.make(Buffer.of(attempts, 1)),
          });
        }),
      );

      const request = yield* Scope.make();
      const listener = yield* Scope.provide(feeds.listen("station", url, "stream"), request);

      const audio = yield* bodyOf(listener).pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* TestClock.adjust(499);
      assert.strictEqual(attempts, 1);
      yield* TestClock.adjust(1);
      assert.strictEqual(attempts, 2);
      yield* TestClock.adjust(999);
      assert.strictEqual(attempts, 2);
      yield* TestClock.adjust(1);
      assert.strictEqual(attempts, 3);
      yield* TestClock.adjust(1999);
      assert.strictEqual(attempts, 3);
      yield* TestClock.adjust(1);
      assert.strictEqual(attempts, 4);
      assert.deepStrictEqual(Array.from(Buffer.concat(yield* Fiber.join(audio))), [1, 4]);
      yield* Scope.close(request, Exit.void);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(attempts, 4);
    }),
  );

  it.effect("ends playback when a reconnect is blocked", () =>
    Effect.gen(function* () {
      let attempts = 0;

      const feeds = yield* feedsWith(() =>
        Effect.suspend(() => {
          attempts += 1;

          return attempts === 1
            ? Effect.succeed({
                url,
                contentType: "audio/mpeg",
                metaint: null,
                body: Stream.make(Buffer.of(1)),
              })
            : Effect.fail(new RadioError({ reason: "blocked" }));
        }),
      );

      const listener = yield* feeds.listen("station", url, "stream");
      const metadata = yield* feeds.listen("station", url, "metadata");
      const events = yield* bodyOf(metadata).pipe(Stream.runDrain, Effect.flip, Effect.forkChild);
      const audio = yield* bodyOf(listener).pipe(Stream.runDrain, Effect.flip, Effect.forkChild);

      yield* TestClock.adjust("30 seconds");
      assert.strictEqual((yield* Fiber.join(audio)).reason, "blocked");
      assert.strictEqual((yield* Fiber.join(events)).reason, "blocked");
      assert.strictEqual(attempts, 2);
    }),
  );

  it.effect("opens a new feed once retries stop, even while old listeners drain", () =>
    Effect.gen(function* () {
      let attempts = 0;

      const feeds = yield* feedsWith(() =>
        Effect.suspend(() => {
          attempts += 1;

          if (attempts > 1) return Effect.fail(new RadioError({ reason: "dead" }));

          return Effect.succeed({
            url,
            contentType: "audio/mpeg",
            metaint: null,
            body: Stream.make(Buffer.of(1)),
          });
        }),
      );

      const first = yield* feeds.listen("station", url, "stream");
      assert.strictEqual((yield* firstChunk(first))[0], 1);
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(attempts, 6);

      const result = yield* Effect.exit(feeds.listen("station", url, "stream"));
      assert.isTrue(Exit.isFailure(result));
      assert.strictEqual(attempts, 7);
    }),
  );

  it.effect("resets the retry budget after sustained playback", () =>
    Effect.gen(function* () {
      let attempts = 0;

      const feeds = yield* feedsWith(() =>
        Effect.sync(() => {
          attempts += 1;

          return {
            url,
            contentType: "audio/mpeg",
            metaint: null,
            body: Stream.fromEffect(
              Effect.delay(Effect.succeed(Buffer.of(attempts)), "31 seconds"),
            ),
          };
        }),
      );

      yield* feeds.listen("station", url, "stream");
      yield* TestClock.adjust("4 minutes");
      assert.strictEqual(attempts, 8);
    }),
  );

  it.effect("keeps the opening connection for the second listener when the first cancels", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();

      const feeds = yield* feedsWith(() =>
        Effect.gen(function* () {
          attempts += 1;
          yield* Deferred.succeed(started, undefined);
          yield* Deferred.await(release);

          return {
            url,
            contentType: "audio/mpeg",
            metaint: null,
            body: Stream.make(Buffer.of(42)),
          };
        }),
      );

      const first = yield* feeds
        .listen("station", url, "stream")
        .pipe(Effect.scoped, Effect.forkChild);

      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(feeds.listen("station", url, "stream"));

      yield* TestClock.adjust(1);
      yield* Fiber.interrupt(first);
      yield* Deferred.succeed(release, undefined);
      const feed = yield* Fiber.join(second);

      assert.strictEqual((yield* firstChunk(feed))[0], 42);
      assert.strictEqual(attempts, 1);
    }),
  );

  it.effect("refuses a disguised HLS playlist at the start of a late listener's audio", () =>
    Effect.gen(function* () {
      const played = yield* Deferred.make<void>();

      const feeds = yield* feedsWith(() =>
        Effect.succeed({
          url,
          contentType: "audio/mpeg",
          metaint: null,
          body: Stream.make(
            Buffer.from("mp3"),
            Buffer.from("\ufeff "),
            Buffer.from("#EX"),
            Buffer.from("TM3U\n"),
            Buffer.from("http://localhost/secret\n"),
          ).pipe(
            Stream.concat(Stream.fromEffectDrain(Deferred.succeed(played, undefined))),
            Stream.concat(Stream.never),
          ),
        }),
      );

      yield* feeds.listen("station", url, "metadata");
      yield* Deferred.await(played);
      const late = yield* feeds.listen("station", url, "stream");
      const error = yield* Effect.flip(firstChunk(late));

      assert.strictEqual(error.reason, "unsupported");
    }),
  );

  it.effect("refuses unsupported codecs before any response bytes", () =>
    Effect.gen(function* () {
      const feeds = yield* feedsWith(() =>
        Effect.succeed({
          url,
          contentType: "audio/ogg",
          metaint: null,
          body: Stream.never,
        }),
      );

      const error = yield* Effect.flip(feeds.listen("station", url, "test"));

      assert.strictEqual(error.reason, "unsupported");
    }),
  );
});
