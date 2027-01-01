import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import * as consumers from "node:stream/consumers";

import { NodeServices } from "@effect/platform-node";
import type { LogRecord } from "@lar-media/contracts/diagnostics";
import {
  type Brand,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Scope,
  Stream,
} from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as CoreCallLog from "../core/core-call-log.ts";
import fixtures from "../core/function-log-fixtures/entries.json" with { type: "json" };
import * as Outbound from "../http/outbound.ts";
import * as LogReader from "../logging/log-reader.ts";
import * as Observability from "../observability.ts";
import { freePort, makeWorkDir, removeDir, writeText } from "../testing/core-host.ts";
import { core, eventually, personIn, runHost } from "../testing/core-stack.ts";
import type { Person } from "../testing/core-stack.ts";
import { testConfigLayer } from "../testing/test-config.ts";

const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> => Effect.runPromise(effect);

/** The calls the backend keeps; more than this many since a stop leaves calls unread. */
const BUFFER_CALLS = 1000;

let workDirs: Array<string> = [];

let member: Person;

let personScope: Scope.Closeable;

/** What `Core.calls_missed` says about the span its calls fell in. */
const MissedSpan = Schema.Struct({
  reason: Schema.Literal("buffer_full"),
  since: Schema.String,
  until: Schema.String,
  spans: Schema.Literal(1),
  gapMs: Schema.Finite,
});

/** A follower and the retained log it writes, in a data folder that outlives it. */
interface Follower {
  readonly records: () => Promise<ReadonlyArray<LogRecord>>;
  readonly stop: () => Promise<void>;
}

/**
 * Starts the service's logging and a follower of the stack core's log in `dataDir`, through the
 * production layer unless `options` replaces its settings, and unless told otherwise waits until
 * it follows.
 */
const startFollower = async (
  dataDir: string,
  options: Partial<CoreCallLog.Options> = {},
  following = true,
): Promise<Follower> => {
  const config = testConfigLayer({
    DATA_DIR: dataDir,
    LOG_LEVEL: "debug",
    CONVEX_URL: core?.url ?? "",
    CONVEX_SELF_HOSTED_ADMIN_KEY: core?.adminKey ?? "",
  });

  const follower =
    Object.keys(options).length === 0
      ? CoreCallLog.layer
      : Layer.effectDiscard(
          CoreCallLog.make({
            convexUrl: core?.url ?? "",
            adminKey: Redacted.make(core?.adminKey ?? ""),
            cursorFile: join(dataDir, "core-calls.cursor"),
            slowMs: 1000,
            ...options,
          }),
        );

  const scope = await run(Scope.make());

  const context = await run(
    Layer.buildWithScope(
      follower.pipe(
        Layer.provideMerge(Observability.layer),
        Layer.provide(config),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, Outbound.layer)),
      ),
      scope,
    ),
  );

  // A first start holds a cursor, saved to disk, once it read the newest call; calls made before
  // then are not followed.
  if (following) {
    const saved = Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;

      return yield* fs.exists(join(dataDir, "core-calls.cursor"));
    }).pipe(Effect.provide(context));

    await eventually("the follower's first read", async () =>
      (await run(saved)) ? Option.some(true) : Option.none(),
    );
  }

  return {
    records: async () => {
      const found = await run(
        Effect.scoped(LogReader.read({ grep: "Core.", limit: 5000 })).pipe(Effect.provide(context)),
      );

      return found.matches.map((match) => match.record);
    },
    stop: () => run(Scope.close(scope, Exit.void)),
  };
};

const newDataDir = async (): Promise<string> => {
  const dir = await makeWorkDir("media-core-calls-");

  workDirs.push(dir);

  return join(dir, "data");
};

/**
 * A throw inside the core: `seed` refuses a row count it cannot add, naming the count, which the
 * caller sees only where the backend runs without `--redact-logs-to-client`.
 */
const throwInCore = async (rows: number): Promise<void> => {
  await expect(
    runHost("core/limitsProbe:seed", { group: "core-calls", from: 0, rows }, Schema.Unknown),
  ).rejects.toThrow("core/limitsProbe:seed failed");
};

const marker = (): number => -Math.floor(1 + Math.random() * 1e9);

const withError = (records: ReadonlyArray<LogRecord>, text: string) =>
  records.filter(
    (record) =>
      record.message === "Core.call_failed" &&
      record.annotations["error"] === `Error: seed adds 1 to 8000 rows; got ${text}`,
  );

const waitFor = (
  follower: Follower,
  what: string,
  pick: (records: ReadonlyArray<LogRecord>) => ReadonlyArray<LogRecord>,
): Promise<ReadonlyArray<LogRecord>> =>
  eventually(what, async () => {
    const picked = pick(await follower.records());

    return picked.length > 0 ? Option.some(picked) : Option.none();
  });

describe.skipIf(core === undefined)("the core's calls in the retained log", () => {
  beforeAll(async () => {
    personScope = await run(Scope.make());
    member = await personIn(personScope, "member", "corecalls");
  });

  afterAll(async () => {
    await run(Scope.close(personScope, Exit.void));
    await Promise.all(workDirs.map(removeDir));
    workDirs = [];
  });

  it("keeps a refused, a failed, and a slow call", { timeout: 120_000 }, async () => {
    // A refusal that takes `slowMs` is logged as slow, so the slow call has a follower of its own.
    const follower = await startFollower(await newDataDir(), { slowMs: 60_000 });
    const slowFollower = await startFollower(await newDataDir(), { slowMs: 50 });
    const rows = marker();
    const group = `core-calls-slow-${crypto.randomUUID().slice(0, 8)}`;

    try {
      const refused = await run(
        Effect.flip(
          member.platform.core.server.backups.list({
            paginationOpts: { numItems: 1, cursor: null },
          }),
        ),
      );

      expect(Predicate.isTagged(refused, "Forbidden")).toBe(true);
      await throwInCore(rows);
      await runHost("core/limitsProbe:seed", { group, from: 0, rows: 8000 }, Schema.Unknown);

      const [refusal] = await waitFor(follower, "the forbidden call's line", (records) =>
        records.filter(
          (record) =>
            record.message === "Core.call_refused" &&
            record.annotations["function"] === "core/server/backups:list",
        ),
      );

      expect(refusal?.level).toBe("INFO");
      expect(refusal?.annotations).toMatchObject({
        kind: "query",
        caller: "httpApi",
        identity: "user",
        code: "forbidden",
        reason: null,
        error: null,
      });
      expect(refusal?.annotations["at"]).toMatch(/^core\/[\w/]+\.ts:\d+:\d+$/u);

      const [failure] = await waitFor(follower, "the throw's line", (records) =>
        withError(records, String(rows)),
      );

      expect(failure?.level).toBe("ERROR");
      expect(failure?.annotations).toMatchObject({
        function: "core/limitsProbe:seed",
        kind: "mutation",
        identity: "instance_admin",
      });
      expect(failure?.annotations["at"]).toMatch(/^core\/limitsProbe\.ts:\d+:\d+$/u);

      const [slow] = await waitFor(slowFollower, "the slow seed's line", (records) =>
        records.filter(
          (record) =>
            record.message === "Core.call_slow" &&
            record.annotations["function"] === "core/limitsProbe:seed",
        ),
      );

      expect(slow?.level).toBe("WARN");
      expect(slow?.annotations["elapsedMs"]).toBeGreaterThanOrEqual(50);
    } finally {
      await Promise.all([follower.stop(), slowFollower.stop()]);
      await clearGroup(group);
    }
  });

  it(
    "keeps a refused action, and a signed-out caller's malformed calls as signed-out refusals",
    { timeout: 120_000 },
    async () => {
      const follower = await startFollower(await newDataDir());
      const text = `zqxmark${crypto.randomUUID().replaceAll("-", "")}`;

      try {
        const refused = await run(
          Effect.flip(member.platform.core.accounts.invites.create({ role: "member" })),
        );

        expect(Predicate.isTagged(refused, "Forbidden")).toBe(true);
        await failSignedOut({ path: "music/playlists:list", args: text, format: "json" });
        await failSignedOut({ path: `music/library:${text}`, args: {}, format: "json" });

        const [action] = await waitFor(follower, "the refused action's line", (records) =>
          records.filter(
            (record) =>
              record.message === "Core.call_refused" &&
              record.annotations["function"] === "core/accounts/invites:create",
          ),
        );

        expect(action?.level).toBe("INFO");
        expect(action?.annotations).toMatchObject({
          kind: "action",
          caller: "httpApi",
          code: "forbidden",
          reason: null,
          error: null,
        });
        expect(action?.annotations["at"]).toMatch(/^core\/[\w/]+\.ts:\d+:\d+$/u);

        const malformed = await Promise.all(
          (
            [
              ["music/playlists:list", "invalid_args"],
              ["unknown", "unknown_function"],
            ] as const
          ).map(async ([fn, code]) => {
            const [line] = await waitFor(follower, `the ${code} line`, (records) =>
              records.filter(
                (record) =>
                  record.message === "Core.signed_out_call" &&
                  record.annotations["function"] === fn &&
                  record.annotations["code"] === code,
              ),
            );

            return line;
          }),
        );

        for (const line of malformed) {
          expect(line?.level).toBe("INFO");
          expect(line?.annotations).toMatchObject({
            outcome: "refused",
            kind: "query",
            caller: "httpApi",
            identity: "unknown",
            reason: null,
            error: null,
            at: null,
          });
        }

        expect(JSON.stringify(await follower.records())).not.toContain(text);
      } finally {
        await follower.stop();
      }
    },
  );

  it(
    "writes an album that replaces a queue a client follows page by page as a refusal",
    { timeout: 120_000 },
    async () => {
      const follower = await startFollower(await newDataDir());
      const listener = await personIn(personScope, "member", "albums", "websocket");
      const { userId } = await run(listener.platform.core.auth.sessions.current());
      const [prisma = [], viennaBlue = []] = await seedAlbums(userId, ["Prisma", "Vienna Blue"]);
      const pages: Array<number> = [];

      await run(listener.platform.music.queue.play({ trackIds: [...prisma] }));

      const top = await run(
        listener.platform.music.queue.list({ paginationOpts: { numItems: 5, cursor: null } }),
      );

      // The apps follow each page of the queue live; a new queue lists another generation, so the
      // backend refuses the cursor the second page follows, and the app starts over from the top.
      const second = Effect.runFork(
        Stream.runForEach(
          listener.platform.music.queue.list.watch({
            paginationOpts: { numItems: 5, cursor: top.continueCursor },
          }),
          (page) => Effect.sync(() => pages.push(page.page.length)),
        ).pipe(Effect.exit),
      );

      try {
        await eventually("the second page", async () =>
          pages.length > 0 ? Option.some(true) : Option.none(),
        );
        await run(listener.platform.music.queue.play({ trackIds: [...viennaBlue] }));

        const [refusal] = await waitFor(follower, "the refused cursor's line", (records) =>
          records.filter(
            (record) =>
              record.message === "Core.call_refused" &&
              record.annotations["function"] === "music/queue:list",
          ),
        );

        expect(refusal?.level).toBe("INFO");
        expect(refusal?.annotations).toMatchObject({
          kind: "query",
          caller: "client",
          identity: "user",
          code: "invalid_cursor",
          reason: null,
          error: null,
        });
        expect(
          (await follower.records()).filter(
            (record) => record.level === "ERROR" || record.message === "Core.call_failed",
          ),
        ).toEqual([]);
      } finally {
        await run(Fiber.interrupt(second));
        await follower.stop();
      }
    },
  );

  it(
    "writes nothing for a member's page with read limits Convex itself refuses",
    { timeout: 120_000 },
    async () => {
      const follower = await startFollower(await newDataDir());

      try {
        await run(
          member.platform.music.queue.list({
            paginationOpts: { numItems: 5, cursor: null, maximumRowsRead: 0 },
          }),
        );
        await run(
          member.platform.music.queue.list({
            paginationOpts: { numItems: 5, cursor: null, maximumBytesRead: 0.5 },
          }),
        );

        // The follower reads calls in the order they ended, so once it wrote this later refusal it
        // had read both pages.
        await run(
          Effect.flip(
            member.platform.core.server.backups.list({
              paginationOpts: { numItems: 1, cursor: null },
            }),
          ),
        );
        await waitFor(follower, "the later refusal's line", (records) =>
          records.filter((record) => record.annotations["function"] === "core/server/backups:list"),
        );

        expect(
          (await follower.records()).filter(
            (record) =>
              record.level === "ERROR" || record.annotations["function"] === "music/queue:list",
          ),
        ).toEqual([]);
      } finally {
        await follower.stop();
      }
    },
  );

  it(
    "writes a signed-out caller's failed sign-in below ERROR, with the call it made",
    { timeout: 120_000 },
    async () => {
      const follower = await startFollower(await newDataDir());
      // `@convex-dev/auth` quotes a token's first and last five characters in its error.
      const text = `zqxmark${crypto.randomUUID().replaceAll("-", "")}qzqzq`;

      try {
        await callSignedOut("action", {
          path: "auth:signIn",
          args: { refreshToken: text },
          format: "json",
        });

        const signInCalls: ReadonlySet<unknown> = new Set(["auth:signIn", "auth:store"]);

        const lines = await waitFor(follower, "the sign-in's lines", (records) => {
          const signIn = records.filter(
            (record) =>
              record.message === "Core.signed_out_call" &&
              signInCalls.has(record.annotations["function"]),
          );

          return signIn.length >= 2 ? signIn : [];
        });

        expect(lines).toHaveLength(2);
        expect(
          lines.map((line) => [
            line.level,
            line.annotations["function"],
            line.annotations["caller"],
          ]),
        ).toEqual(
          expect.arrayContaining([
            ["WARN", "auth:signIn", "httpApi"],
            ["WARN", "auth:store", "action"],
          ]),
        );

        for (const line of lines) {
          expect(line.annotations).toMatchObject({
            outcome: "failed",
            identity: "unknown",
            reason: "uncaught",
            error: null,
            at: null,
          });
        }

        const records = JSON.stringify(await follower.records());

        expect(records).not.toContain("zqxma");
        expect(records).not.toContain("qzqzq");
      } finally {
        await follower.stop();
      }
    },
  );

  it(
    "writes a failed scheduled function and the call it made at ERROR, with the message",
    { timeout: 120_000 },
    async () => {
      const follower = await startFollower(await newDataDir());
      const rows = marker();

      try {
        await runHost(
          "core/limitsProbe:seedLater",
          { group: "core-calls", from: 0, rows },
          Schema.Unknown,
        );

        const lines = await waitFor(follower, "the scheduled function's lines", (records) => {
          const failed = withError(records, String(rows));

          return failed.length >= 2 ? failed : [];
        });

        expect(lines).toHaveLength(2);
        expect(
          lines.map((line) => [
            line.level,
            line.annotations["function"],
            line.annotations["kind"],
            line.annotations["caller"],
            line.annotations["identity"],
          ]),
        ).toEqual(
          expect.arrayContaining([
            ["ERROR", "core/limitsProbe:seed", "mutation", "action", "unknown"],
            ["ERROR", "core/limitsProbe:seedFromAction", "action", "scheduler", "unknown"],
          ]),
        );

        for (const line of lines) {
          expect(line.annotations["reason"]).toBe("threw");
          expect(line.annotations["at"]).toMatch(/^core\/limitsProbe\.ts:\d+:\d+$/u);
        }
      } finally {
        await follower.stop();
      }
    },
  );

  it("resumes after a restart without writing a call twice", { timeout: 120_000 }, async () => {
    const dataDir = await newDataDir();
    const [before, whileStopped, after] = [marker(), marker(), marker()];
    const first = await startFollower(dataDir);

    await throwInCore(before);
    await waitFor(first, "the first throw's line", (records) => withError(records, String(before)));
    await first.stop();

    await throwInCore(whileStopped);

    const second = await startFollower(dataDir);

    try {
      await throwInCore(after);
      await waitFor(second, "the last throw's line", (records) =>
        withError(records, String(after)),
      );

      const records = await second.records();

      expect(
        [before, whileStopped, after].map((rows) => withError(records, String(rows)).length),
      ).toEqual([1, 1, 1]);
      expect(records.filter((record) => record.message === "Core.calls_missed")).toEqual([]);
    } finally {
      await second.stop();
    }
  });

  it(
    "says once that calls may be missing when it cannot read its place, and follows again",
    { timeout: 120_000 },
    async () => {
      const dataDir = await newDataDir();
      const [whileStopped, after] = [marker(), marker()];

      await (await startFollower(dataDir)).stop();
      await writeText(join(dataDir, "core-calls.cursor"), "not a place in the log");
      await throwInCore(whileStopped);

      const follower = await startFollower(dataDir);

      try {
        await throwInCore(after);
        await waitFor(follower, "the throw's line after the start", (records) =>
          withError(records, String(after)),
        );

        const records = await follower.records();
        const missed = records.filter((record) => record.message === "Core.calls_missed");

        expect(missed.map((record) => [record.level, record.annotations])).toEqual([
          [
            "WARN",
            expect.objectContaining({
              reason: "cursor_unreadable",
              since: null,
              spans: 1,
              gapMs: null,
            }),
          ],
        ]);
        expect(withError(records, String(whileStopped))).toEqual([]);
      } finally {
        await follower.stop();
      }
    },
  );

  it("says so once when calls it never read are gone", { timeout: 180_000 }, async () => {
    const dataDir = await newDataDir();
    const start = marker();
    const first = await startFollower(dataDir);

    await throwInCore(start);
    await waitFor(first, "the throw's line", (records) => withError(records, String(start)));
    await first.stop();

    const stoppedAt = Date.now();

    await countCalls(BUFFER_CALLS + 100);

    const second = await startFollower(dataDir);

    try {
      const [missed] = await waitFor(second, "the missed calls' line", (records) =>
        records.filter((record) => record.message === "Core.calls_missed"),
      );

      expect(missed?.level).toBe("WARN");

      const span = Schema.decodeUnknownSync(MissedSpan)(missed?.annotations);
      const since = Date.parse(span.since);
      const until = Date.parse(span.until);

      expect(since).toBeLessThanOrEqual(stoppedAt);
      expect(until).toBeGreaterThan(since);
      expect(Math.abs(span.gapMs - (until - since))).toBeLessThanOrEqual(1);
    } finally {
      await second.stop();
    }
  });

  it(
    "warns once while the log is unreadable and says when it reads again",
    { timeout: 120_000 },
    async () => {
      const proxy = await startProxy(core?.url ?? "");
      const follower = await startFollower(await newDataDir(), { convexUrl: proxy.url });
      const rows = marker();

      try {
        proxy.setDown(true);
        // Wake any in-flight long-poll on a quiet backend so the follower immediately hits the 404.
        await countCalls(1);
        await waitFor(follower, "the unreadable line", (records) =>
          records.filter((record) => record.message === "Core.log_unreadable"),
        );
        // A second failed read, while the log is already known to be unreadable, warns no more.
        await eventually(
          "a second refused read",
          async () => (proxy.refusedReads() >= 2 ? Option.some(true) : Option.none()),
          60_000,
          50,
        );

        proxy.setDown(false);
        await throwInCore(rows);
        await waitFor(follower, "the throw's line after the outage", (records) =>
          withError(records, String(rows)),
        );

        const records = await follower.records();
        const unreadable = records.filter((record) => record.message === "Core.log_unreadable");

        expect(unreadable.map((record) => record.annotations)).toEqual([
          { source: "log", reason: "missing", status: 404 },
        ]);
        expect(unreadable[0]?.level).toBe("WARN");
        expect(records.filter((record) => record.message === "Core.log_resumed")).toHaveLength(1);
      } finally {
        await follower.stop();
        await proxy.close();
      }
    },
  );

  it(
    "names the function list when it is the read that fails, and writes the line after",
    { timeout: 120_000 },
    async () => {
      const proxy = await startProxy(core?.url ?? "");
      const follower = await startFollower(await newDataDir(), { convexUrl: proxy.url });
      const rows = marker();

      try {
        proxy.setListDown(true);
        await throwInCore(rows);

        const [unreadable] = await waitFor(follower, "the unreadable line", (records) =>
          records.filter((record) => record.message === "Core.log_unreadable"),
        );

        expect(unreadable?.annotations).toEqual({
          source: "function_list",
          reason: "missing",
          status: 404,
        });
        expect(withError(await follower.records(), String(rows))).toEqual([]);

        proxy.setListDown(false);

        const [failure] = await waitFor(follower, "the throw's line after the outage", (records) =>
          withError(records, String(rows)),
        );

        expect(failure?.annotations["function"]).toBe("core/limitsProbe:seed");
        expect(
          (await follower.records()).filter((record) => record.message === "Core.log_resumed"),
        ).toHaveLength(1);
      } finally {
        await follower.stop();
        await proxy.close();
      }
    },
  );

  it("warns that the backend refuses the key", { timeout: 60_000 }, async () => {
    const follower = await startFollower(
      await newDataDir(),
      { adminKey: Redacted.make("not-the-admin-key") },
      false,
    );

    try {
      await waitFor(follower, "the refused key's line", (records) =>
        records.filter((record) => record.message === "Core.log_unreadable"),
      );

      const unreadable = (await follower.records()).filter(
        (record) => record.message === "Core.log_unreadable",
      );

      expect(unreadable.map((record) => record.annotations)).toEqual([
        { source: "log", reason: "refused", status: 401 },
      ]);
    } finally {
      await follower.stop();
    }
  });

  it(
    "writes the runs of crons the backend skipped while it was paused as INFO lines, and no failure",
    { timeout: 60_000 },
    async () => {
      const proxy = await startProxy(core?.url ?? "");
      const follower = await startFollower(await newDataDir(), { convexUrl: proxy.url });

      try {
        // Inject a real backend cron-skipped entry through the log stream so this checks the full
        // follower pipeline without relying on a high-frequency polling cron.
        proxy.injectEntry({
          ...fixtures.cronRunsSkippedAfterStop,
          timestamp: Date.now() / 1000,
        });
        // Wake any in-flight long-poll on a quiet backend so the proxy delivers the injected entry.
        await countCalls(1);

        const skipped = await waitFor(follower, "the skipped cron line", (records) =>
          records.filter((record) => record.message === "Core.cron_runs_skipped"),
        );

        expect(
          skipped.every(
            (record) =>
              record.level === "INFO" &&
              record.annotations["caller"] === "cron" &&
              record.annotations["function"] === "core/jobs/leases:releaseExpired" &&
              Number(record.annotations["runs"]) >= 1,
          ),
        ).toBe(true);
        expect(
          (await follower.records()).filter((record) => record.message === "Core.call_failed"),
        ).toEqual([]);
      } finally {
        await follower.stop();
        await proxy.close();
      }
    },
  );

  it(
    "writes a failure that comes after a page of strangers' calls too large to read whole",
    { timeout: 300_000 },
    async () => {
      const dataDir = await newDataDir();
      const rows = marker();

      await (await startFollower(dataDir)).stop();

      try {
        // The calls land in the one page the follower reads when it starts again, past the longest
        // string V8 builds, which a page read whole into one string cannot pass.
        await floodSignedOut(PAST_STRING_LIMIT_CALLS, "C".repeat(LARGEST_ARGUMENT_BYTES));
        await throwInCore(rows);

        const follower = await startFollower(dataDir);

        try {
          await waitFor(follower, "the throw's line after the large page", (records) =>
            withError(records, String(rows)),
          );

          const records = await follower.records();

          const signedOut = records.filter(
            (record) =>
              record.message === "Core.signed_out_call" &&
              record.annotations["function"] === "music/playlists:list",
          );

          expect(signedOut.length).toBeGreaterThan(0);
          expect(
            signedOut.map((line) => [line.annotations["code"], line.annotations["error"]]),
          ).toEqual(signedOut.map(() => ["invalid_args", null]));
          expect(
            records.filter(
              (record) =>
                record.message === "Core.log_unreadable" || record.message === "Core.log_stalled",
            ),
          ).toEqual([]);
        } finally {
          await follower.stop();
        }
      } finally {
        // A follower's first start reads the whole buffer; later ones should not read these calls.
        await countCalls(BUFFER_CALLS + 100);
      }
    },
  );
});

/** An argument, in bytes, just inside the 16 MiB body the backend's HTTP API takes. */
const LARGEST_ARGUMENT_BYTES = Math.round(15.9 * 1024 * 1024);

/** Calls of `LARGEST_ARGUMENT_BYTES` whose entries make a page past V8's longest string. */
const PAST_STRING_LIMIT_CALLS = Math.ceil(0x1fffffe8 / LARGEST_ARGUMENT_BYTES) + 1;

/**
 * Makes `calls` signed-out calls with `argument`, which the backend refuses and quotes whole in the
 * call's entry, 4 at a time.
 */
const floodSignedOut = async (calls: number, argument: string): Promise<void> => {
  if (calls <= 0) return;

  await Promise.all(
    Array.from({ length: Math.min(calls, 4) }, () =>
      failSignedOut({ path: "music/playlists:list", args: argument, format: "json" }),
    ),
  );
  await floodSignedOut(calls - 4, argument);
};

/** Twelve songs on each album in `albums`, in a library `managerId` manages, by album. */
const seedAlbums = async (
  managerId: string,
  albums: ReadonlyArray<string>,
): Promise<ReadonlyArray<ReadonlyArray<string & Brand.Brand<"Id<tracks>">>>> => {
  const [library] = await runHost(
    "music/probe:seed",
    {
      managerId,
      libraries: [
        {
          name: `core-calls-${crypto.randomUUID().slice(0, 8)}`,
          items: albums.flatMap((album) =>
            Array.from({ length: 12 }, (_, track) => ({
              name: `${album} ${String(track + 1)}`,
              explicit: false,
              album,
            })),
          ),
        },
      ],
    },
    Schema.Array(
      Schema.Struct({ itemIds: Schema.Array(Schema.String.pipe(Schema.brand("Id<tracks>"))) }),
    ),
  );

  const ids = library?.itemIds ?? [];

  return albums.map((_, index) => ids.slice(index * 12, (index + 1) * 12));
};

/** Makes `calls` successful calls, which the follower reads and never writes, 50 at a time. */
const countCalls = async (calls: number): Promise<void> => {
  if (calls <= 0) return;

  await Promise.all(
    Array.from({ length: Math.min(calls, 50) }, () =>
      runHost("core/limitsProbe:count", { group: "core-calls" }, Schema.Finite),
    ),
  );
  await countCalls(calls - 50);
};

const clearGroup = async (group: string): Promise<void> => {
  const page = await runHost(
    "core/limitsProbe:clear",
    { groupPrefix: group, cursor: null },
    Schema.Struct({ isDone: Schema.Boolean }),
  );

  if (!page.isDone) await clearGroup(group);
};

interface Proxy {
  readonly url: string;
  /** Answers every request 404 while down. */
  readonly setDown: (down: boolean) => void;
  /** How many reads of the log were answered 404 while down. */
  readonly refusedReads: () => number;
  /** Answers the follower's list of functions, a query, 404 while down. */
  readonly setListDown: (down: boolean) => void;
  /** Appends one log entry to the next `/api/stream_function_logs` response. */
  readonly injectEntry: (entry: Schema.Json) => void;
  readonly close: () => Promise<void>;
}

const CallFailed = Schema.Struct({ status: Schema.Literal("error") });

/** A call of the core's HTTP API. */
interface ApiCall {
  readonly path: string;
  readonly args: Schema.Json;
  readonly format: "json";
}

/** Sends `body` to the core's HTTP API as a signed-out call of `kind`, which the backend fails. */
const callSignedOut = async (kind: "query" | "action", body: ApiCall): Promise<void> => {
  const response = await fetch(`${core?.url ?? ""}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  Schema.decodeUnknownSync(CallFailed)(await response.json());
};

const failSignedOut = (body: ApiCall): Promise<void> => callSignedOut("query", body);

const forward = async (
  url: string,
  request: IncomingMessage,
  response: ServerResponse,
  injected: Array<Schema.Json>,
) => {
  try {
    const headers = {
      authorization: request.headers.authorization ?? "",
      "content-type": request.headers["content-type"] ?? "application/json",
    };

    const answer = await fetch(
      url,
      request.method === "POST"
        ? { method: "POST", headers, body: await consumers.text(request) }
        : { headers },
    );

    const text = await answer.text();

    const shouldInject =
      injected.length > 0 &&
      answer.status === 200 &&
      request.url?.startsWith("/api/stream_function_logs") === true;

    if (shouldInject) {
      const parsed = Schema.decodeUnknownSync(
        Schema.Struct({ entries: Schema.Array(Schema.Json), newCursor: Schema.Finite }),
      )(JSON.parse(text));

      const extras = injected.splice(0);

      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          entries: [...parsed.entries, ...extras],
          newCursor: parsed.newCursor,
        }),
      );

      return;
    }

    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(text);
  } catch {
    response.writeHead(502).end();
  }
};

/**
 * Forwards to `target`, the log's reads and the follower's list of functions, or answers 404 as a
 * backend without the route would while down.
 */
const startProxy = async (target: string): Promise<Proxy> => {
  let down = false;
  let listDown = false;
  let refusedReads = 0;
  const injected: Array<Schema.Json> = [];

  const server: Server = createServer((request, response) => {
    if (down || (listDown && request.url === "/api/query")) {
      if (request.url?.startsWith("/api/stream_function_logs") === true) refusedReads += 1;

      response.writeHead(404).end();

      return;
    }

    void forward(`${target}${request.url ?? "/"}`, request, response, injected);
  });

  const port = await freePort();

  await new Promise<void>((resolve) => {
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    url: `http://127.0.0.1:${String(port)}`,
    setDown: (value) => {
      down = value;
    },
    refusedReads: () => refusedReads,
    setListDown: (value) => {
      listDown = value;
    },
    injectEntry: (entry) => {
      injected.push(entry);
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
