import { NodeServices } from "@effect/platform-node";
import { assert, expect, layer } from "@effect/vitest";
import type { LogRecord } from "@lar-media/contracts/diagnostics";
import { Clock, Deferred, Effect, FileSystem, Logger, Option, Path, Redacted } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import type { HttpClientError, HttpClientRequest } from "effect/http";
import { TestClock } from "effect/testing";

import { decodeRecord } from "../logging/log-query.ts";
import * as RetainedLogs from "../logging/retained-logs.ts";
import * as CoreCallLog from "./core-call-log.ts";
import fixtures from "./function-log-fixtures/entries.json" with { type: "json" };

const encoder = new TextEncoder();

/** The longest string V8 can build, which a page read whole into one string cannot pass. */
const STRING_LIMIT = 0x1fffffe8;

/** Calls of 16 MiB each, as many as the backend's HTTP API takes, whose entries pass it. */
const CALLS_PAST_LIMIT = Math.ceil(STRING_LIMIT / (16 << 20)) + 1;

/** How the fake backend answers one read of the log. */
type Answer = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>;

const answer =
  (body: string | ReadableStream<Uint8Array>): Answer =>
  (request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body, { status: 200 })));

const page = (entries: ReadonlyArray<object>, newCursor: number): Answer =>
  answer(JSON.stringify({ entries, newCursor }));

/** The functions the fake backend lists, as `_system/cli/modules:apiSpec` names them. */
const FUNCTIONS = JSON.stringify({
  status: "success",
  value: [
    { functionType: "Mutation", identifier: "core/limitsProbe.js:seed" },
    { functionType: "Query", identifier: "music/playlists.js:list" },
    { functionType: "Mutation", identifier: "core/jobs/leases.js:releaseExpired" },
  ],
});

/** A body made from `chunks` as it is read, which breaks off with `cut` when given one. */
const streamOf = (chunks: Iterable<Uint8Array>, cut?: Error): ReadableStream<Uint8Array> => {
  const iterator = chunks[Symbol.iterator]();

  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      const next = iterator.next();

      if (next.done !== true) controller.enqueue(next.value);
      else if (cut === undefined) controller.close();
      else controller.error(cut);
    },
  });
};

/**
 * The start of a page whose entries are `calls` signed-out calls of 16 MiB each, every byte of
 * which the backend copied into the call's error, followed by `rest`.
 */
function* hugePage(calls: number, rest: string): Generator<Uint8Array> {
  const megabyte = new Uint8Array(1 << 20).fill(0x43);

  const [before = "", after = ""] = JSON.stringify(fixtures.invalidBareString).split(
    "zqxmarkbarestring",
  );

  yield encoder.encode('{"entries":[');

  for (let call = 0; call < calls; call++) {
    yield encoder.encode(`${call === 0 ? "" : ","}${before}`);

    for (let part = 0; part < 16; part++) yield megabyte;

    yield encoder.encode(after);
  }

  yield encoder.encode(rest);
}

/** What the follower writes and the cursors it asks the log from. */
interface Run {
  readonly logged: ReadonlyArray<LogRecord>;
  readonly cursors: ReadonlyArray<number>;
  /** When the follower asked for each page, by the clock it runs on. */
  readonly askedAt: ReadonlyArray<number>;
  readonly checkpointedLogs: ReadonlyArray<string>;
}

/**
 * Follows a fake backend that answers the log's reads with `answers` in turn, then with empty
 * pages at the cursor asked, until the test's scope ends; from `saved` when given, as a cursor
 * file holds it.
 */
const follow = (
  answers: ReadonlyArray<Answer>,
  saved?: number,
  options?: { readonly recordCheckpoints: boolean },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "media-core-call-log-" });
    const cursorFile = path.join(directory, "core-calls.cursor");
    const logDirectory = path.join(directory, "logs");

    const retained = yield* RetainedLogs.make({
      directory: logDirectory,
      retention: { maxBytes: 64 * 1024 * 1024, maxAgeMs: 7 * 24 * 60 * 60 * 1000 },
    });

    if (saved !== undefined) {
      yield* fs.writeFileString(cursorFile, JSON.stringify({ cursor: saved, waiting: [] }));
    }

    const logged: Array<LogRecord> = [];
    const cursors: Array<number> = [];
    const askedAt: Array<number> = [];
    const checkpointedLogs: Array<string> = [];

    const cursorFs = FileSystem.FileSystem.of({
      ...fs,
      rename: (from, to) =>
        Effect.gen(function* () {
          const files = yield* fs.readDirectory(logDirectory);

          const logs = yield* Effect.forEach(files, (file) =>
            fs.readFileString(path.join(logDirectory, file)),
          );

          checkpointedLogs.push(logs.join("\n"));

          yield* fs.rename(from, to);
        }),
    });

    const capture = Logger.map(Logger.formatJson, (line) => {
      for (const record of Option.toArray(decodeRecord(line))) {
        retained.append(line, Date.parse(record.timestamp));
        logged.push(record);
      }
    });

    const client = HttpClient.make((request, url) => {
      if (url.pathname === "/api/query") return answer(FUNCTIONS)(request);

      const cursor = Number(url.searchParams.get("cursor"));

      return Effect.flatMap(Clock.currentTimeMillis, (now) => {
        cursors.push(cursor);
        askedAt.push(now);

        return (answers[cursors.length - 1] ?? page([], cursor))(request);
      });
    });

    yield* CoreCallLog.make({
      convexUrl: "http://core.test",
      adminKey: Redacted.make("admin-key"),
      cursorFile,
      slowMs: 1000,
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provideService(
        FileSystem.FileSystem,
        options?.recordCheckpoints === true ? cursorFs : fs,
      ),
      Effect.provideService(RetainedLogs.Service, retained),
      Effect.provideService(Logger.CurrentLoggers, new Set([capture])),
    );

    return { logged, cursors, askedAt, checkpointedLogs } satisfies Run;
  });

/** Lets real time pass, for the follower's file writes, whatever clock the test runs on. */
const breathe = Effect.promise(
  () =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    }),
);

/** Waits up to about 20 s for `done`, running `tick` between looks. */
const until = (what: string, done: () => boolean, tick: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    for (let look = 0; look < 2000; look++) {
      if (done()) return;

      yield* tick;
      yield* breathe;
    }

    assert.fail(`timed out waiting for ${what}`);
  });

const lines = (run: Run, message: string): ReadonlyArray<LogRecord> =>
  run.logged.filter((record) => record.message === message);

/** How long the follower waited between its second read and its third. */
const gapAfterSecondRead = (run: Run): number => (run.askedAt[2] ?? 0) - (run.askedAt[1] ?? 0);

const failedSeed = (run: Run): ReadonlyArray<LogRecord> =>
  lines(run, "Core.call_failed").filter(
    (record) => record.annotations["function"] === "core/limitsProbe:seed",
  );

/** Five minutes past the test clock's start, as a cursor file set ahead of the clock holds. */
const AHEAD = 300_000;

layer(NodeServices.layer, { excludeTestServices: true })("the follower, in real time", (it) => {
  it.effect(
    "writes a real failure that comes after a page of strangers' calls too large to hold",
    () =>
      Effect.gen(function* () {
        const run = yield* follow([
          page([fixtures.cron], 10),
          answer(
            streamOf(
              hugePage(
                CALLS_PAST_LIMIT,
                `,${JSON.stringify(fixtures.failedThrow)}],"newCursor":50}`,
              ),
            ),
          ),
        ]);

        yield* until("the failure's line", () => failedSeed(run).length > 0);
        yield* until("a read after the page", () => run.cursors.includes(50));

        expect(failedSeed(run)[0]?.level).toBe("ERROR");
        expect(
          lines(run, "Core.signed_out_call").every(
            (record) =>
              record.level === "INFO" &&
              record.annotations["function"] === "music/playlists:list" &&
              record.annotations["code"] === "invalid_args",
          ),
        ).toBe(true);
        expect(lines(run, "Core.signed_out_call").length).toBeGreaterThan(0);
        expect([...lines(run, "Core.log_unreadable"), ...lines(run, "Core.log_stalled")]).toEqual(
          [],
        );
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  it.effect(
    "says a page that breaks off is unreachable, reads it again, and writes its calls once",
    () =>
      Effect.gen(function* () {
        const whole = JSON.stringify({ entries: [fixtures.failedThrow], newCursor: 11 });

        const run = yield* follow([
          page([fixtures.cron], 10),
          answer(streamOf([encoder.encode(whole.slice(0, 200))], new TypeError("terminated"))),
          page([fixtures.failedThrow], 11),
        ]);

        yield* until("the failure's line", () => failedSeed(run).length > 0);
        yield* until("a read after the page", () => run.cursors.includes(11));

        expect(lines(run, "Core.log_unreadable").map((record) => record.annotations)).toEqual([
          { source: "log", reason: "unreachable", status: 200 },
        ]);
        expect(failedSeed(run)).toHaveLength(1);
        expect(lines(run, "Core.log_resumed")).toHaveLength(1);
        expect(run.cursors.slice(0, 3)).toEqual([0, 10, 10]);
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  it.effect(
    "says a page too large to hold that is not a page is malformed, and follows on",
    () =>
      Effect.gen(function* () {
        const run = yield* follow([
          page([fixtures.cron], 10),
          answer(streamOf(hugePage(CALLS_PAST_LIMIT, ",not json"))),
          page([fixtures.failedThrow], 11),
        ]);

        yield* until("the failure's line", () => failedSeed(run).length > 0);

        expect(lines(run, "Core.log_unreadable").map((record) => record.annotations)).toEqual([
          { source: "log", reason: "malformed", status: 200 },
        ]);
        expect(lines(run, "Core.log_resumed")).toHaveLength(1);
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );
});

layer(NodeServices.layer)("the follower, on the test clock", (it) => {
  it.effect(
    "starts again from its cursor when a read outlasts its time limit and never ends",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();

        yield* TestClock.setTime(1000);

        const run = yield* follow([
          page([fixtures.cron], 10),
          (request) =>
            Effect.uninterruptible(Deferred.await(release)).pipe(
              Effect.andThen(page([], 10)(request)),
            ),
          page([fixtures.failedThrow], 11),
        ]);

        // Runs before the follower's scope ends, which waits for the read to stop.
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        yield* until("the hanging read", () => run.cursors.length >= 2);
        yield* until(
          "the failure's line",
          () => failedSeed(run).length > 0,
          TestClock.adjust("1 second"),
        );

        const [stalled, ...more] = lines(run, "Core.log_stalled");

        expect(more).toEqual([]);
        expect(stalled?.level).toBe("WARN");
        expect(stalled?.annotations["reason"]).toBe("no_read");
        expect(stalled?.annotations["sinceReadMs"]).toBeGreaterThanOrEqual(180_000);
        expect(run.cursors.slice(0, 3)).toEqual([0, 10, 10]);
        expect(gapAfterSecondRead(run)).toBeGreaterThanOrEqual(180_000 + 60_000);
        expect(lines(run, "Core.log_resumed")).toHaveLength(1);
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  it.effect("checks a cursor only a few seconds ahead before starting the long poll", () =>
    Effect.gen(function* () {
      const cursor = 5000;
      yield* TestClock.setTime(1000);

      const run = yield* follow([page([fixtures.cron], 1), page([], 1)], cursor);

      yield* until("the second read", () => run.cursors.length >= 2);

      expect(run.cursors.slice(0, 2)).toEqual([0, 1]);
      expect(lines(run, "Core.calls_missed")).toHaveLength(1);
    }).pipe(Effect.scoped),
  );

  it.effect("flushes the retained page before advancing the cursor", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);

      const run = yield* follow([page([fixtures.failedThrow], 11), page([], 11)], 10, {
        recordCheckpoints: true,
      });

      yield* until("a read after the failure", () => run.cursors.includes(11));

      expect(run.checkpointedLogs[0]).toContain("Core.call_failed");
    }).pipe(Effect.scoped),
  );

  it.effect(
    "says calls may be missing and begins after the newest call when it starts from a cursor ahead of the clock",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(150_000);

        const run = yield* follow(
          [page([fixtures.cron], 120_000), page([fixtures.failedThrow], 121_000)],
          AHEAD,
        );

        yield* until(
          "the failure's line",
          () => failedSeed(run).length > 0,
          TestClock.adjust("1 second"),
        );

        const [missed, ...more] = lines(run, "Core.calls_missed");

        expect(more).toEqual([]);
        expect(missed?.level).toBe("WARN");
        expect(missed?.annotations).toMatchObject({
          reason: "cursor_ahead",
          since: null,
          until: new Date(120_000).toISOString(),
        });
        expect(run.cursors.slice(0, 2)).toEqual([0, 120_000]);
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  it.effect(
    "says calls may be missing when a backend that restarted logs every call behind its cursor",
    () =>
      Effect.gen(function* () {
        // The backend's clock ran ahead, then it restarted on the right time: its new calls are
        // stamped behind the cursor the follower holds, and no page after the cursor holds them.
        yield* TestClock.setTime(150_000);

        const run = yield* follow([
          page([], 10),
          page([fixtures.cron], AHEAD),
          page([fixtures.cron], 50_000),
          page([fixtures.failedThrow], 51_000),
        ]);

        yield* until(
          "the failure's line",
          () => failedSeed(run).length > 0,
          TestClock.adjust("1 second"),
        );

        expect(
          lines(run, "Core.calls_missed").map((record) => [
            record.annotations["reason"],
            record.annotations["until"],
          ]),
        ).toEqual([["cursor_ahead", new Date(50_000).toISOString()]]);
        expect(run.cursors.slice(0, 4)).toEqual([0, 10, 0, 50_000]);
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  it.effect(
    "keeps its place, with no line, while the backend still logs calls after a cursor ahead of the clock",
    () =>
      Effect.gen(function* () {
        // A clock that stepped back while the backend ran: it stamps each call after the last.
        yield* TestClock.setTime(150_000);

        const run = yield* follow([
          page([], 10),
          page([fixtures.cron], AHEAD),
          page([fixtures.cron], AHEAD),
          page([fixtures.failedThrow], AHEAD + 1),
          () => Effect.never,
        ]);

        yield* until(
          "the failure's line",
          () => failedSeed(run).length > 0,
          TestClock.adjust("1 second"),
        );

        expect(lines(run, "Core.calls_missed")).toEqual([]);
        expect(run.cursors.slice(0, 4)).toEqual([0, 10, 0, AHEAD]);
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );

  it.effect(
    "says so and starts again from its cursor when its loop dies",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(1000);

        const run = yield* follow([
          page([fixtures.cron], 10),
          () => Effect.die(new Error("a defect in the read")),
          page([fixtures.failedThrow], 11),
        ]);

        yield* until(
          "the failure's line",
          () => failedSeed(run).length > 0,
          TestClock.adjust("1 second"),
        );

        expect(
          lines(run, "Core.log_stalled").map((record) => record.annotations["reason"]),
        ).toEqual(["stopped"]);
        expect(run.cursors.slice(0, 3)).toEqual([0, 10, 10]);
        expect(gapAfterSecondRead(run)).toBeGreaterThanOrEqual(60_000);
        expect(lines(run, "Core.log_resumed")).toHaveLength(1);
      }).pipe(Effect.scoped),
    { timeout: 60_000 },
  );
});
