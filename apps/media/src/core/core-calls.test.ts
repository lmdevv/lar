/**
 * Every fixture in `function-log-fixtures/entries.json` is an entry the pinned Convex backend
 * (`deploy/convex-backend.image`) logged on a dev stack, unchanged: `refusedSignedOutOverHttp` with
 * `--redact-logs-to-client` on, as the image and the NixOS module run it, which leaves the
 * admin's function log whole. `slowMutation` is `core/limitsProbe:seed` of 8,000 rows on a
 * backend held to 0.15 CPU, and `retriedAttempt` and `failedConflict` are 60 concurrent
 * `core/limitsProbe:add` calls of one group.
 */
import { Option, Schema } from "effect";
import { assert, describe, it } from "vitest";

import {
  type CallLine,
  classify,
  Completion,
  makeCallBudget,
  MESSAGE_MAX,
  SUPPRESSED_LINES_MAX,
} from "./core-calls.ts";
import fixtures from "./function-log-fixtures/entries.json" with { type: "json" };

const SLOW_MS = 1000;

const entry = (name: keyof typeof fixtures): Completion =>
  Schema.decodeUnknownSync(Completion)(fixtures[name]);

const line = (name: keyof typeof fixtures): CallLine => {
  const classified = classify(entry(name), SLOW_MS);

  assert.isTrue(Option.isSome(classified), `${name} gets a line`);

  return Option.getOrThrow(classified);
};

const refused = (code: "forbidden" | "unauthenticated", fn = "core/f:g"): CallLine => ({
  outcome: "refused",
  function: fn,
  kind: "query",
  caller: "client",
  identity: "user",
  elapsedMs: 5,
  endedAt: 0,
  requestId: "r",
  code,
  error: "no",
  at: null,
  retrying: false,
});

describe("classify", () => {
  it("keeps a refusal's code and message, and where the core refused it", () => {
    assert.deepStrictEqual(line("refusedOverWebsocket"), {
      outcome: "refused",
      function: "core/server/backups:list",
      kind: "query",
      caller: "client",
      identity: "user",
      elapsedMs: 9,
      endedAt: fixtures.refusedOverWebsocket.timestamp * 1000,
      requestId: fixtures.refusedOverWebsocket.requestId,
      code: "forbidden",
      error: "This session lacks the admin scope",
      at: "core/auth/caller.ts:96:32",
      retrying: false,
    });

    assert.include(line("refusedSignedOutOverHttp"), {
      outcome: "refused",
      caller: "httpApi",
      identity: "unknown",
      code: "unauthenticated",
      at: "core/auth/caller.ts:138:13",
    });
  });

  it("keeps an unexpected throw's message and the frame that threw it", () => {
    assert.include(line("failedThrow"), {
      outcome: "failed",
      function: "core/limitsProbe:seed",
      kind: "mutation",
      caller: "httpApi",
      identity: "instance_admin",
      code: null,
      error: "Error: seed adds 1 to 8000 rows; got 0",
      at: "core/limitsProbe.ts:29:4",
    });
  });

  it("drops the argument a validator error quotes", () => {
    const failed = line("failedValidator");

    assert.strictEqual(
      failed.error,
      "ArgumentValidationError: Value does not match validator. Path: .rows",
    );
    assert.include(fixtures.failedValidator.error, 'Value: "x"');
  });

  it("keeps a write conflict the backend gave up retrying as a failure", () => {
    assert.include(line("failedConflict"), { outcome: "failed", retrying: false });
    assert.match(line("failedConflict").error ?? "", /^Documents read from or written to/);
  });

  it("marks a call of at least the slow threshold slow, with its time", () => {
    assert.include(line("slowMutation"), {
      outcome: "slow",
      function: "core/limitsProbe:seed",
      elapsedMs: 2353,
      error: null,
      code: null,
    });
    assert.isTrue(Option.isNone(classify(entry("slowMutation"), 2354)));
  });

  it("reports a slow attempt the backend retries only as slow", () => {
    assert.include(line("retriedAttempt"), { outcome: "slow", retrying: true, error: null });
    assert.isTrue(Option.isNone(classify(entry("retriedAttempt"), 60_000)));
  });

  it("makes a slow refusal a slow line that keeps its code", () => {
    const slow = classify(entry("refusedOverWebsocket"), 1);

    assert.deepInclude(Option.getOrThrow(slow), { outcome: "slow", code: "forbidden" });
  });

  it("writes nothing for a call that succeeded in time", () => {
    for (const name of [
      "cron",
      "scheduled",
      "action",
      "mutationRunByAction",
      "httpAction",
      "cachedQuery",
    ] as const) {
      assert.isTrue(Option.isNone(classify(entry(name), SLOW_MS)), name);
    }
  });

  it("names each caller", () => {
    const callers = (["cron", "scheduled", "mutationRunByAction", "httpAction"] as const).map(
      (name) => Option.getOrThrow(classify(entry(name), 0)).caller,
    );

    assert.deepStrictEqual(callers, ["cron", "scheduler", "action", "http"]);
    assert.strictEqual(Option.getOrThrow(classify(entry("httpAction"), 0)).kind, "httpAction");
  });

  it("redacts a message before it bounds it", () => {
    const token = `mk_${"a".repeat(20)}.${"b".repeat(40)}`;

    const failed = classify(
      { ...entry("failedThrow"), error: `Uncaught Error: ${"x".repeat(290)} ${token}\n` },
      SLOW_MS,
    );

    const message = Option.getOrThrow(failed).error ?? "";

    assert.strictEqual(message.length, MESSAGE_MAX);
    assert.notInclude(message, "mk_aaaa");
  });
});

describe("call budget", () => {
  it("lets one function's refusals through in a burst, then counts them", () => {
    const budget = makeCallBudget();
    const written = Array.from({ length: 50 }, () => budget.allow(refused("forbidden"), 0));

    assert.strictEqual(written.filter(Boolean).length, 5);
    assert.deepStrictEqual(budget.drain(), {
      keys: [{ outcome: "refused", function: "core/f:g", code: "forbidden", calls: 45 }],
      rest: { functions: 0, calls: 0 },
    });
    assert.isTrue(budget.allow(refused("forbidden"), 60_000));
  });

  it("gives a routine refusal one line every 10 minutes", () => {
    const budget = makeCallBudget();
    const allow = (now: number) => budget.allow(refused("unauthenticated"), now);

    assert.deepStrictEqual(
      [allow(0), allow(1), allow(599_000), allow(600_000)],
      [true, false, false, true],
    );
  });

  it("holds every call together to the shared budget", () => {
    const budget = makeCallBudget();

    const written = Array.from({ length: 200 }, (_, index) =>
      budget.allow(refused("forbidden", `core/f:g${String(index)}`), 0),
    );

    assert.strictEqual(written.filter(Boolean).length, 60);

    const report = budget.drain();

    assert.strictEqual(report.keys.length, SUPPRESSED_LINES_MAX);
    assert.deepStrictEqual(report.rest, { functions: 140 - SUPPRESSED_LINES_MAX, calls: 130 });
  });
});
