import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { join } from "node:path";
import * as consumers from "node:stream/consumers";

import { NodeServices } from "@effect/platform-node";
import type { LogRecord } from "@lar-media/contracts/diagnostics";
import {
  Effect,
  Exit,
  FileSystem,
  Layer,
  Option,
  Predicate,
  Redacted,
  Schema,
  Scope,
} from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import * as CoreCallLog from "../core/core-call-log.ts";
import * as Outbound from "../http/outbound.ts";
import * as LogReader from "../logging/log-reader.ts";
import * as Observability from "../observability.ts";
import { freePort, makeWorkDir, removeDir } from "../testing/core-host.ts";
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
  since: Schema.String,
  until: Schema.String,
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
    const follower = await startFollower(await newDataDir(), { slowMs: 50 });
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

      const [slow] = await waitFor(follower, "the slow seed's line", (records) =>
        records.filter(
          (record) =>
            record.message === "Core.call_slow" &&
            record.annotations["function"] === "core/limitsProbe:seed",
        ),
      );

      expect(slow?.level).toBe("WARN");
      expect(slow?.annotations["elapsedMs"]).toBeGreaterThanOrEqual(50);
    } finally {
      await follower.stop();
      await clearGroup(group);
    }
  });

  it(
    "keeps a refused action and a caller's malformed calls as refusals with no caller text",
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
                  record.message === "Core.call_refused" &&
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
        await waitFor(follower, "the unreadable line", (records) =>
          records.filter((record) => record.message === "Core.log_unreadable"),
        );
        await new Promise((resolve) => setTimeout(resolve, 4000));

        const unreadable = (await follower.records()).filter(
          (record) => record.message === "Core.log_unreadable",
        );

        expect(unreadable.map((record) => record.annotations)).toEqual([
          { reason: "missing", status: 404 },
        ]);
        expect(unreadable[0]?.level).toBe("WARN");

        proxy.setDown(false);
        await throwInCore(rows);
        await waitFor(follower, "the throw's line after the outage", (records) =>
          withError(records, String(rows)),
        );

        const records = await follower.records();

        expect(records.filter((record) => record.message === "Core.log_resumed")).toHaveLength(1);
      } finally {
        await follower.stop();
        await proxy.close();
      }
    },
  );

  it(
    "warns once when the backend refuses the key, and keeps the service up",
    { timeout: 60_000 },
    async () => {
      const follower = await startFollower(
        await newDataDir(),
        { adminKey: Redacted.make("not-the-admin-key") },
        false,
      );

      try {
        await waitFor(follower, "the refused key's line", (records) =>
          records.filter((record) => record.message === "Core.log_unreadable"),
        );
        await new Promise((resolve) => setTimeout(resolve, 4000));

        const unreadable = (await follower.records()).filter(
          (record) => record.message === "Core.log_unreadable",
        );

        expect(unreadable.map((record) => record.annotations)).toEqual([
          { reason: "refused", status: 401 },
        ]);
      } finally {
        await follower.stop();
      }
    },
  );
});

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
  readonly setDown: (down: boolean) => void;
  readonly close: () => Promise<void>;
}

const CallFailed = Schema.Struct({ status: Schema.Literal("error") });

/** A call of the core's HTTP API. */
interface ApiCall {
  readonly path: string;
  readonly args: Schema.Json;
  readonly format: "json";
}

/** Sends `body` to the core's HTTP API as a signed-out query, which the backend fails. */
const failSignedOut = async (body: ApiCall): Promise<void> => {
  const response = await fetch(`${core?.url ?? ""}/api/query`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  Schema.decodeUnknownSync(CallFailed)(await response.json());
};

const forward = async (url: string, request: IncomingMessage, response: ServerResponse) => {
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

    response.writeHead(answer.status, { "content-type": "application/json" });
    response.end(await answer.text());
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

  const server: Server = createServer((request, response) => {
    if (down) {
      response.writeHead(404).end();

      return;
    }

    void forward(`${target}${request.url ?? "/"}`, request, response);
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
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
