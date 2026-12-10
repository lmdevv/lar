/**
 * Every fixture in `function-log-fixtures/entries.json` is an entry the pinned Convex backend
 * (`deploy/convex-backend.image`) logged on a dev stack, unchanged: `refusedSignedOutOverHttp` with
 * `--redact-logs-to-client` on, as the image and the NixOS module run it, which leaves the
 * admin's function log whole. `slowMutation` is `core/limitsProbe:seed` of 8,000 rows on a
 * backend held to 0.15 CPU, and `retriedAttempt` and `failedConflict` are 60 concurrent
 * `core/limitsProbe:add` calls of one group. The `refusedAction…` entries are `lar admin invites
 * create` as a member, `lar admin users create` of a taken name, and a guest link with guest links
 * off; the `invalid…` and `unknown…` entries are signed-out calls over the HTTP API with markers
 * (`zqxmark…`) where the caller chooses text; `…InActionMutation` and `…RunByAction` are
 * `core/limitsProbe:seedFromAction`, whose `seed` throws or refuses its `rows`.
 */
import * as fc from "fast-check";
import { Option, Schema } from "effect";
import { assert, describe, it } from "vitest";

import {
  type CallLine,
  classify,
  Completion,
  type FunctionNames,
  makeCallBudget,
  MESSAGE_MAX,
  SUPPRESSED_LINES_MAX,
  UNKNOWN_FUNCTION,
} from "./core-calls.ts";
import fixtures from "./function-log-fixtures/entries.json" with { type: "json" };

type Fixture = keyof typeof fixtures;

const SLOW_MS = 1000;

/** The core's functions the fixtures name, as the follower lists them from the backend. */
const FUNCTIONS: FunctionNames = new Set([
  "core/server/backups:list",
  "core/scans:domains",
  "core/limitsProbe:seed",
  "core/limitsProbe:add",
  "core/limitsProbe:seedFromAction",
  "core/jobs/leases:releaseExpired",
  "core/sessions:purge",
  "core/auth/apiKeys:issueServiceKey",
  "core/auth/apiKeys:storeServiceKey",
  "core/server:info",
  "core/accounts/invites:create",
  "core/accounts/users:create",
  "core/auth/caller:check",
  "core/guests/links:create",
  "music/playlists:list",
  "music/playlists:create",
  "music/library:search",
  "movies/titles:get",
  "GET /.well-known/jwks.json",
]);

const FIXTURES = Object.keys(fixtures).filter((name): name is Fixture =>
  Object.hasOwn(fixtures, name),
);

const entry = (name: Fixture): Completion => Schema.decodeUnknownSync(Completion)(fixtures[name]);

const line = (name: Fixture, slowMs = SLOW_MS): CallLine => {
  const classified = classify(entry(name), slowMs, FUNCTIONS);

  assert.isTrue(Option.isSome(classified), `${name} gets a line`);

  return Option.getOrThrow(classified);
};

const budgetLine = (
  outcome: CallLine["outcome"],
  fn: string,
  code: CallLine["code"] = null,
): CallLine => ({
  outcome,
  function: fn,
  kind: "query",
  caller: "client",
  identity: "user",
  elapsedMs: 5,
  endedAt: 0,
  requestId: "0123456789abcdef",
  code,
  reason: outcome === "failed" ? "threw" : null,
  error: null,
  at: null,
  retrying: false,
});

describe("classify", () => {
  it("keeps a refusal's code and where the core refused it, not its message", () => {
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
      reason: null,
      error: null,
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

  it("reads a refusal an action passes on from a call it ran", () => {
    const refusals = (
      [
        ["refusedAction", "core/accounts/invites:create", "forbidden", "core/auth/caller.ts:96:32"],
        [
          "refusedActionConflict",
          "core/accounts/users:create",
          "conflict",
          "core/accounts/users.ts:62:25",
        ],
        [
          "refusedActionGuestLinks",
          "core/guests/links:create",
          "forbidden",
          "core/guests/links.ts:92:6",
        ],
      ] as const
    ).map(([name, fn, code, at]) => [name, fn, code, at, line(name)] as const);

    for (const [name, fn, code, at, refused] of refusals) {
      assert.deepInclude(
        refused,
        {
          outcome: "refused",
          function: fn,
          kind: "action",
          caller: "httpApi",
          code,
          reason: null,
          error: null,
          at,
        },
        name,
      );
    }

    assert.deepInclude(line("refusedRunByAction"), {
      outcome: "refused",
      function: "core/auth/caller:check",
      caller: "action",
      code: "forbidden",
      at: "core/auth/caller.ts:96:32",
    });
  });

  it("keeps the message and the throw site of an Error the core's code threw", () => {
    assert.deepInclude(line("failedThrow"), {
      outcome: "failed",
      function: "core/limitsProbe:seed",
      kind: "mutation",
      caller: "httpApi",
      identity: "instance_admin",
      code: null,
      reason: "threw",
      error: "Error: seed adds 1 to 8000 rows; got 0",
      at: "core/limitsProbe.ts:29:4",
    });

    for (const [name, caller, kind] of [
      ["failedInActionMutation", "httpApi", "action"],
      ["failedRunByAction", "action", "mutation"],
    ] as const) {
      assert.deepInclude(
        line(name),
        {
          outcome: "failed",
          caller,
          kind,
          reason: "threw",
          error: "Error: seed adds 1 to 8000 rows; got 0",
          at: "core/limitsProbe.ts:33:4",
        },
        name,
      );
    }
  });

  it("refuses a caller's malformed call with a code and none of the backend's text", () => {
    const malformed = [
      ["failedValidator", "core/limitsProbe:seed", "invalid_args"],
      ["invalidBareString", "music/playlists:list", "invalid_args"],
      ["invalidOneElementArray", "music/playlists:list", "invalid_args"],
      ["invalidActionBareString", "core/accounts/invites:create", "invalid_args"],
      ["invalidExtraField", "music/library:search", "invalid_args"],
      ["invalidReservedField", "music/library:search", "invalid_args"],
      ["invalidWrongType", "music/library:search", "invalid_args"],
      ["invalidEncoding", "music/library:search", "invalid_args"],
      ["invalidWrongTableId", "movies/titles:get", "invalid_args"],
      ["unknownFunction", UNKNOWN_FUNCTION, "unknown_function"],
      ["unknownModule", UNKNOWN_FUNCTION, "unknown_function"],
      ["internalCalledPublicly", "core/limitsProbe:seed", "unknown_function"],
      ["queryCalledAsMutation", "music/library:search", "unknown_function"],
    ] as const;

    for (const [name, fn, code] of malformed) {
      assert.deepInclude(
        line(name),
        { outcome: "refused", function: fn, code, reason: null, error: null, at: null },
        name,
      );
    }
  });

  it("fails a malformed call the core made itself", () => {
    for (const [name, caller] of [
      ["invalidInActionMutation", "httpApi"],
      ["invalidRunByAction", "action"],
    ] as const) {
      assert.deepInclude(
        line(name),
        { outcome: "failed", caller, code: null, reason: "invalid_args", error: null },
        name,
      );
    }
  });

  it("fails a write conflict the backend gave up retrying, without its text", () => {
    assert.deepInclude(line("failedConflict"), {
      outcome: "failed",
      reason: "write_conflict",
      error: null,
      at: null,
      retrying: false,
    });
  });

  it("names a function or route the core does not have unknown", () => {
    assert.strictEqual(line("unmatchedRoute", 0).function, UNKNOWN_FUNCTION);
    assert.strictEqual(line("httpAction", 0).function, "GET /.well-known/jwks.json");

    const deployed = Option.getOrThrow(
      classify(entry("unknownFunction"), SLOW_MS, new Set(["music/library:zqxmarkfunction"])),
    );

    assert.strictEqual(deployed.function, "music/library:zqxmarkfunction");
  });

  it("keeps a request id only in the backend's own form", () => {
    assert.strictEqual(line("failedThrow").requestId, fixtures.failedThrow.requestId);

    const sent = classify(
      { ...entry("failedThrow"), requestId: "chosen-by-the-caller" },
      SLOW_MS,
      FUNCTIONS,
    );

    assert.isNull(Option.getOrThrow(sent).requestId);
  });

  it("marks a call of at least the slow threshold slow, with its time", () => {
    assert.deepInclude(line("slowMutation"), {
      outcome: "slow",
      function: "core/limitsProbe:seed",
      elapsedMs: 2353,
      error: null,
      code: null,
      reason: null,
    });
    assert.isTrue(Option.isNone(classify(entry("slowMutation"), 2354, FUNCTIONS)));
  });

  it("reports a slow attempt the backend retries only as slow", () => {
    assert.deepInclude(line("retriedAttempt"), { outcome: "slow", retrying: true, error: null });
    assert.isTrue(Option.isNone(classify(entry("retriedAttempt"), 60_000, FUNCTIONS)));
  });

  it("makes a slow refusal a slow line that keeps its code", () => {
    assert.deepInclude(line("refusedOverWebsocket", 1), { outcome: "slow", code: "forbidden" });
  });

  it("writes nothing for a call that succeeded in time", () => {
    for (const name of [
      "cron",
      "scheduled",
      "action",
      "mutationRunByAction",
      "httpAction",
      "cachedQuery",
      "unmatchedRoute",
    ] as const) {
      assert.isTrue(Option.isNone(classify(entry(name), SLOW_MS, FUNCTIONS)), name);
    }
  });

  it("names each caller and identity, and any the backend adds as other", () => {
    const callers = (["cron", "scheduled", "mutationRunByAction", "httpAction"] as const).map(
      (name) => line(name, 0).caller,
    );

    assert.deepStrictEqual(callers, ["cron", "scheduler", "action", "http"]);
    assert.strictEqual(line("httpAction", 0).kind, "httpAction");

    const added = classify(
      { ...entry("failedThrow"), caller: "Replica", identityType: "operator" },
      SLOW_MS,
      FUNCTIONS,
    );

    assert.deepInclude(Option.getOrThrow(added), { caller: "other", identity: "other" });
  });

  it("redacts the core's message before it bounds it", () => {
    const token = `mk_${"a".repeat(20)}.${"b".repeat(40)}`;

    const failed = classify(
      {
        ...entry("failedThrow"),
        error: `Uncaught Error: ${"x".repeat(290)} ${token}\n    at handler (../../convex/core/limitsProbe.ts:29:4)\n`,
      },
      SLOW_MS,
      FUNCTIONS,
    );

    const message = Option.getOrThrow(failed).error ?? "";

    assert.strictEqual(message.length, MESSAGE_MAX);
    assert.notInclude(message, "mk_aaaa");
  });
});

/** Text a caller might send, with pieces of the backend's wording, frames, and line breaks. */
const callerText = fc.string({
  unit: fc.constantFrom(
    "a",
    "Z",
    "7",
    " ",
    '"',
    "'",
    "`",
    "\n",
    "\\",
    ":1:2)",
    "    at f (",
    "    at async g (",
    "../../convex/",
    "commands/core/",
    "Uncaught Error: ",
    'Uncaught ConvexError: {"code":"forbidden","message":"',
    "Value: ",
  ),
  maxLength: 8,
});

/**
 * A caller's text holding the one marker no line may show, sometimes where a forged frame would
 * make it a source location, or followed by a forged frame that would make it a thrown message.
 */
const markedText = fc
  .tuple(
    callerText,
    fc.constantFrom(
      "zqxmark",
      "\n    at f (../../convex/zqxmark.ts:1:2)\n",
      "\n    at async f (../../commands/core/zqxmark.ts:1:2)",
      "zqxmark\n    at f (../../convex/core/x.ts:1:2)\n",
      "Uncaught Error: zqxmark\n    at f (../../convex/core/x.ts:1:2)",
    ),
    callerText,
  )
  .map(([before, marked, after]) => `${before}${marked}${after}`);

const CAPTURED_MARKERS = /zqxmark[a-z]*|tx75pmszmfbw8w7zqzyetmkg2n8kvk2b|(?<=Value: ")x(?=")/gu;

/**
 * `fixture` with the caller's text in every place a caller chooses: where the capture's markers
 * stand (argument values, field names, a function the core lacks, the wrong-table id), the
 * function's name, and the request id.
 */
const withCallerText = (fixture: Fixture, text: string): Completion => {
  const captured = entry(fixture);

  return {
    ...captured,
    identifier: text,
    requestId: text,
    error: captured.error?.replace(CAPTURED_MARKERS, () => text) ?? null,
  };
};

/**
 * `invalidBareString` as an action that passed the string on to a call would fail: the backend
 * wraps the call's error in `Uncaught Error: `, as `invalidInActionMutation` shows, which puts the
 * caller's text on the first line of an error thrown in JavaScript.
 */
const bareStringPassedOn = (text: string): Completion => {
  const passed = withCallerText("invalidBareString", text);

  return {
    ...passed,
    caller: "HttpApi",
    udfType: "Action",
    error: `Uncaught Error: ${passed.error ?? ""}`,
  };
};

describe("no line holds text a caller wrote", () => {
  it("shows no marker a caller placed, in any field of any line", () => {
    const templates = [
      ...FIXTURES.map((name) => (text: string) => withCallerText(name, text)),
      bareStringPassedOn,
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...templates),
        markedText,
        fc.constantFrom(0, SLOW_MS),
        (template, text, slowMs) => {
          const classified = classify(template(text), slowMs, FUNCTIONS);

          return Option.match(classified, {
            onNone: () => true,
            onSome: (written) => !JSON.stringify(written).includes("zqxmark"),
          });
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("drops every captured marker from the line its real entry gets", () => {
    const marked = FIXTURES.filter((name) => JSON.stringify(fixtures[name]).includes("zqxmark"));

    assert.isAtLeast(marked.length, 10);

    for (const name of marked) {
      const written = classify(entry(name), 0, FUNCTIONS);

      assert.notInclude(JSON.stringify(Option.getOrThrow(written)), "zqxmark", name);
    }
  });
});

describe("call budget", () => {
  it("lets one function's refusals through in a burst, then counts them", () => {
    const budget = makeCallBudget();

    const written = Array.from({ length: 50 }, () =>
      budget.allow(budgetLine("refused", "core/f:g", "forbidden"), 0),
    );

    assert.strictEqual(written.filter(Boolean).length, 5);
    assert.deepStrictEqual(budget.drain(), {
      keys: [{ outcome: "refused", function: "core/f:g", code: "forbidden", calls: 45 }],
      rest: { functions: 0, calls: 0 },
    });
    assert.isTrue(budget.allow(budgetLine("refused", "core/f:g", "forbidden"), 60_000));
  });

  it("gives a routine refusal one line every 10 minutes", () => {
    const budget = makeCallBudget();

    const allow = (now: number) =>
      budget.allow(budgetLine("refused", "core/f:g", "unauthenticated"), now);

    assert.deepStrictEqual(
      [allow(0), allow(1), allow(599_000), allow(600_000)],
      [true, false, false, true],
    );
  });

  it("still writes a failure while refusals flood", () => {
    const budget = makeCallBudget();

    const refusals = Array.from({ length: 500 }, (_, index) =>
      budget.allow(budgetLine("refused", `core/f:g${String(index)}`, "forbidden"), index),
    );

    const unknown = Array.from({ length: 500 }, (_, index) =>
      budget.allow(budgetLine("refused", UNKNOWN_FUNCTION, "unknown_function"), index),
    );

    assert.isAtMost(refusals.filter(Boolean).length + unknown.filter(Boolean).length, 30);
    assert.isTrue(budget.allow(budgetLine("failed", "core/f:broken"), 500));
  });

  it("holds each outcome to its own share of 80 lines at once", () => {
    const budget = makeCallBudget();

    const written = (["failed", "refused", "slow"] as const).map(
      (outcome) =>
        Array.from({ length: 200 }, (_, index) =>
          budget.allow(budgetLine(outcome, `core/f:g${String(index)}`), 0),
        ).filter(Boolean).length,
    );

    assert.deepStrictEqual(written, [40, 30, 10]);

    const report = budget.drain();

    assert.strictEqual(report.keys.length, SUPPRESSED_LINES_MAX);
    assert.deepStrictEqual(report.rest, { functions: 600 - 80 - SUPPRESSED_LINES_MAX, calls: 510 });
  });
});
