import { describe, expect, it } from "vitest";
import { Clock, Duration, Effect } from "effect";

import type { LyricsQuery } from "@lar-media/contracts/server-functions";

import { LAR_TEST_TIMEOUT, runScoped } from "../testing/music-fixtures.ts";
import { USER_AGENT } from "../provider-http.ts";
import * as LrclibClient from "./lrclib-client.ts";
import { type FakeLrclibHandler, fakeLrclib, json } from "./testing/fake-lrclib.ts";

const QUERY = {
  artist: "Massive Attack",
  title: "Unfinished Sympathy",
  album: "Blue Lines",
  durationS: 308,
} satisfies LyricsQuery;

const client = (handler: FakeLrclibHandler, options: Partial<LrclibClient.Options> = {}) =>
  Effect.gen(function* () {
    const lrclib = yield* fakeLrclib(handler);

    const made = yield* LrclibClient.make({
      baseUrl: lrclib.url,
      userAgent: USER_AGENT,
      gap: Duration.millis(10),
      timeout: Duration.seconds(2),
      failurePause: Duration.millis(100),
      maxFailurePause: Duration.seconds(1),
      maxBodyBytes: 64 * 1024,
      ...options,
    });

    return { lrclib, client: made };
  });

const timed = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const start = yield* Clock.currentTimeMillis;
    const result = yield* Effect.result(effect);

    return { result, ms: (yield* Clock.currentTimeMillis) - start };
  });

describe("LrclibClient", { timeout: LAR_TEST_TIMEOUT }, () => {
  it("pauses for Retry-After as soon as a 429 arrives, without waiting for its body", () =>
    runScoped(
      Effect.gen(function* () {
        const { client: lrclib } = yield* client(
          () => ({ ...json(429, { message: "slow down" }, { "retry-after": "60" }), stall: true }),
          { maxFailurePause: Duration.minutes(5) },
        );

        const { result, ms } = yield* timed(lrclib.lookup(QUERY, Effect.void));

        expect(ms).toBeLessThan(1000);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "LrclibUnavailable", reason: "rate_limited", pauseMs: 60_000 },
        });
      }),
    ));

  it("pauses no longer than its longest pause, whatever Retry-After asks", () =>
    runScoped(
      Effect.gen(function* () {
        const yearAhead = new Date(Date.now() + 365 * 24 * 3600 * 1000).toUTCString();

        for (const retryAfter of ["86400", yearAhead]) {
          const { client: lrclib } = yield* client(() =>
            json(429, { message: "slow down" }, { "retry-after": retryAfter }),
          );

          expect(yield* Effect.result(lrclib.lookup(QUERY, Effect.void))).toMatchObject({
            failure: { _tag: "LrclibUnavailable", reason: "rate_limited", pauseMs: 1000 },
          });
        }
      }),
    ));

  it("hangs up on an answer slower than the timeout", () =>
    runScoped(
      Effect.gen(function* () {
        const { client: lrclib, lrclib: fake } = yield* client(
          () => ({ status: 200, body: '{"id": 1, ', stall: true }),
          { timeout: Duration.millis(100) },
        );

        const { result } = yield* timed(lrclib.lookup(QUERY, Effect.void));

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "LrclibUnavailable", reason: "timeout" },
        });

        yield* Effect.sleep("200 millis");
        expect(fake.hungUp()).toBe(1);
      }),
    ));

  it("counts an answer larger than the bound as an unreadable record", () =>
    runScoped(
      Effect.gen(function* () {
        const { client: lrclib } = yield* client(
          () => json(200, { id: 1, plainLyrics: "la ".repeat(10_000) }),
          { maxBodyBytes: 1024 },
        );

        const { result } = yield* timed(lrclib.lookup(QUERY, Effect.void));

        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "LrclibMalformed" } });
      }),
    ));

  it("keeps the normal gap after a 400 and lets the next song through", () =>
    runScoped(
      Effect.gen(function* () {
        const { client: lrclib, lrclib: fake } = yield* client(
          ({ params }) =>
            params["track_name"] === QUERY.title
              ? json(400, { error: "bad" })
              : json(200, {
                  id: 2,
                  instrumental: false,
                  plainLyrics: null,
                  syncedLyrics: "[00:01.00]Two",
                }),
          {
            gap: Duration.millis(350),
            failurePause: Duration.minutes(1),
            maxFailurePause: Duration.minutes(1),
          },
        );

        const first = yield* Effect.result(lrclib.lookup(QUERY, Effect.void));

        const second = yield* lrclib
          .lookup({ ...QUERY, title: "Two" }, Effect.void)
          .pipe(Effect.timeout("2 seconds"));

        expect(first).toMatchObject({
          failure: { _tag: "LrclibBadRequest", path: "/api/get", status: 400 },
        });

        expect(second).toMatchObject({ value: { _tag: "Found", recordId: 2 } });
        const requests = fake.requests();
        expect(requests.map((request) => request.path)).toEqual(["/api/get", "/api/get"]);
        const [one, two] = requests;
        expect((two?.at ?? 0) - (one?.at ?? 0)).toBeGreaterThanOrEqual(345);
      }),
    ));

  it("backs off further on repeated server errors", () =>
    runScoped(
      Effect.gen(function* () {
        const { client: lrclib, lrclib: fake } = yield* client(() => json(500, { error: "bad" }));
        const first = yield* timed(lrclib.lookup(QUERY, Effect.void));
        const second = yield* timed(lrclib.lookup(QUERY, Effect.void));

        expect(first.result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "LrclibUnavailable", reason: "server_error", status: 500, pauseMs: 100 },
        });
        expect(second.result).toMatchObject({
          failure: { _tag: "LrclibUnavailable", pauseMs: 200 },
        });

        const [one, two] = fake.requests();

        expect((two?.at ?? 0) - (one?.at ?? 0)).toBeGreaterThanOrEqual(95);
      }),
    ));

  it("refuses 3xx redirects without contacting the redirect target", () =>
    runScoped(
      Effect.gen(function* () {
        const target = yield* fakeLrclib(() =>
          json(200, {
            id: 99,
            instrumental: false,
            plainLyrics: "secret",
            syncedLyrics: null,
          }),
        );

        const { client: lrclib, lrclib: fake } = yield* client(() => ({
          status: 302,
          body: "",
          headers: { location: `${target.url}/secret` },
        }));

        const { result } = yield* timed(lrclib.lookup(QUERY, Effect.void));

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "LrclibUnavailable", reason: "rejected", status: 302 },
        });
        expect(fake.requests().map((request) => request.path)).toEqual(["/api/get"]);
        expect(target.requests()).toEqual([]);
      }),
    ));
});
