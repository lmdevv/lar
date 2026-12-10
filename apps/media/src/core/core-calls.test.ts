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
 * `core/limitsProbe:seedFromAction`, whose `seed` throws or refuses its `rows`. The `signIn…`
 * entries are signed-out `auth:signIn` calls over the HTTP API with an unknown provider, a refresh
 * token that does not parse (with the `auth:store` it ran), and no arguments; the `ws…` entries are
 * sync WebSocket messages whose arguments are not an array, signed out and as a member, and a
 * member's two arguments; the `scheduled…` entries are `core/limitsProbe:seedLater`'s scheduled
 * `seedFromAction` and the `seed` it ran, with no rows and, on a backend held to 0.15 CPU, 8,000.
 * The `invalidCursor…` entries are a member's `music/queue:list` page, over the sync WebSocket and
 * the HTTP API, whose cursor an album played since left from another generation of the queue, and
 * `music/playlists:list` given a queue cursor; the `unparsedCursor…` entries give the queue a
 * cursor that is not one. The `signInAsMember…` entries are `auth:signIn` over the HTTP API with a
 * member's session token: an unknown provider, a refresh token that does not parse (with the
 * `auth:store` it ran), and an invite sign-in that skips the server, which the core refuses;
 * `signInEndedSession` is an unknown provider with the token of a session signed out a moment
 * before, and `signInPassword` and `signInPasswordParse` a signed-out password sign-in through the
 * server and the first call it ran.
 */
import * as fc from "fast-check";
import { Match, Option, Schema } from "effect";
import { assert, describe, it } from "vitest";

import {
  type CallLine,
  classify,
  Completion,
  type FunctionNames,
  levelOf,
  makeCallBudget,
  makeMissedBudget,
  MESSAGE_MAX,
  ROOT_WAIT_MS,
  settle,
  SUPPRESSED_LINES_MAX,
  UNKNOWN_FUNCTION,
  type Waiting,
} from "./core-calls.ts";
import fixtures from "./function-log-fixtures/entries.json" with { type: "json" };

type Fixture = keyof typeof fixtures;

const SLOW_MS = 1000;

/** The core's functions the fixtures name, as the follower lists them from the backend. */
const FUNCTIONS: FunctionNames = new Set([
  "auth:signIn",
  "auth:store",
  "core/server/backups:list",
  "core/scans:domains",
  "core/limitsProbe:seed",
  "core/limitsProbe:add",
  "core/limitsProbe:seedFromAction",
  "core/jobs/leases:releaseExpired",
  "core/together/presence:sweep",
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
  "music/queue:list",
  "core/auth/password:parse",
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

/** The lines `names` settle when the log shows them in one page, in that order. */
const settled = (names: ReadonlyArray<Fixture>, slowMs = SLOW_MS) => {
  const completions = names.map(entry);
  const now = (completions.at(-1)?.timestamp ?? 0) * 1000;

  return settle([], completions, slowMs, FUNCTIONS, now);
};

const budgetLine = (
  outcome: CallLine["outcome"],
  fn: string,
  code: CallLine["code"] = null,
  signedOut = false,
): CallLine => ({
  outcome,
  function: fn,
  kind: "query",
  caller: "client",
  identity: signedOut ? "unknown" : "user",
  signedOut,
  elapsedMs: 5,
  endedAt: 0,
  requestId: "0123456789abcdef",
  code,
  reason: outcome === "failed" ? "threw" : null,
  error: null,
  at: null,
  retrying: false,
  runs: null,
});

describe("classify", () => {
  it("keeps a refusal's code and where the core refused it, not its message", () => {
    assert.deepStrictEqual(line("refusedOverWebsocket"), {
      outcome: "refused",
      function: "core/server/backups:list",
      kind: "query",
      caller: "client",
      identity: "user",
      signedOut: false,
      elapsedMs: 9,
      endedAt: fixtures.refusedOverWebsocket.timestamp * 1000,
      requestId: fixtures.refusedOverWebsocket.requestId,
      code: "forbidden",
      reason: null,
      error: null,
      at: "core/auth/caller.ts:96:32",
      retrying: false,
      runs: null,
    });

    assert.include(line("refusedSignedOutOverHttp"), {
      outcome: "refused",
      caller: "httpApi",
      identity: "unknown",
      signedOut: true,
      code: "unauthenticated",
      at: null,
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
          signedOut: false,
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
      signedOut: false,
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
      signedOut: false,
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
          signedOut: false,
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
      ["failedValidator", "core/limitsProbe:seed", "invalid_args", false],
      ["invalidBareString", "music/playlists:list", "invalid_args", true],
      ["invalidOneElementArray", "music/playlists:list", "invalid_args", true],
      ["invalidActionBareString", "core/accounts/invites:create", "invalid_args", true],
      ["invalidExtraField", "music/library:search", "invalid_args", true],
      ["invalidReservedField", "music/library:search", "invalid_args", true],
      ["invalidWrongType", "music/library:search", "invalid_args", true],
      ["invalidEncoding", "music/library:search", "invalid_args", true],
      ["invalidWrongTableId", "movies/titles:get", "invalid_args", true],
      ["unknownFunction", UNKNOWN_FUNCTION, "unknown_function", true],
      ["unknownModule", UNKNOWN_FUNCTION, "unknown_function", true],
      ["internalCalledPublicly", "core/limitsProbe:seed", "unknown_function", true],
      ["queryCalledAsMutation", "music/library:search", "unknown_function", true],
      ["wsInvalidSignedOut", "music/playlists:list", "invalid_args", true],
      ["wsInvalidMember", "music/playlists:list", "invalid_args", false],
      ["wsInvalidMemberMutation", "music/playlists:create", "invalid_args", false],
      ["wsInvalidMemberAction", "core/accounts/invites:create", "invalid_args", false],
      ["wsTwoArgumentsMember", "music/library:search", "invalid_args", false],
    ] as const;

    for (const [name, fn, code, signedOut] of malformed) {
      const refused = line(name);

      assert.deepInclude(
        refused,
        { outcome: "refused", function: fn, code, signedOut, reason: null, error: null, at: null },
        name,
      );
      assert.strictEqual(levelOf(refused), "Info", name);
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

  it("keeps wording nobody recognises from a signed-in caller visible as a failure", () => {
    const failed = Option.getOrThrow(
      classify(
        { ...entry("wsInvalidMember"), error: "SomeNewBackendWording: of a kind\n" },
        SLOW_MS,
        FUNCTIONS,
      ),
    );

    assert.deepInclude(failed, { outcome: "failed", signedOut: false, reason: "backend" });
    assert.strictEqual(levelOf(failed), "Error");
  });

  it("writes a signed-out caller's failed sign-in below ERROR, with no message", () => {
    for (const name of ["signInUnknownProvider", "signInEmptyArgs"] as const) {
      const failed = line(name);

      assert.deepInclude(
        failed,
        {
          outcome: "failed",
          function: "auth:signIn",
          kind: "action",
          caller: "httpApi",
          identity: "unknown",
          signedOut: true,
          reason: "uncaught",
          error: null,
          at: null,
        },
        name,
      );
      assert.strictEqual(levelOf(failed), "Warn", name);
    }
  });

  it("refuses a cursor the backend cannot continue from, by the form the backend raises it in", () => {
    for (const [name, fn, caller] of [
      ["invalidCursorOverWebsocket", "music/queue:list", "client"],
      ["invalidCursorOverHttp", "music/queue:list", "httpApi"],
      ["invalidCursorOtherQuery", "music/playlists:list", "httpApi"],
      ["unparsedCursorOverWebsocket", "music/queue:list", "client"],
      ["unparsedCursorOverHttp", "music/queue:list", "httpApi"],
    ] as const) {
      const refused = line(name);

      assert.deepInclude(
        refused,
        {
          outcome: "refused",
          function: fn,
          caller,
          identity: "user",
          signedOut: false,
          code: "invalid_cursor",
          reason: null,
          error: null,
          at: "core/lib/paginate.ts:81:7",
        },
        name,
      );
      assert.strictEqual(levelOf(refused), "Info", name);
    }
  });

  it("fails the cursor's wording when the core's code throws it, a caller sends it, or the core made the call", () => {
    const { error } = entry("invalidCursorOverWebsocket");
    const [backendWording = "", ...frames] = (error ?? "").split("\n");
    const thrownFrame = (entry("failedThrow").error ?? "").split("\n").slice(1).join("\n");
    const forgedFrame = frames[0] ?? "";

    const failedAs = (changed: Partial<Completion>): CallLine => {
      const classified = classify(
        { ...entry("invalidCursorOverWebsocket"), ...changed },
        SLOW_MS,
        FUNCTIONS,
      );

      assert.isTrue(Option.isSome(classified));

      return Option.getOrThrow(classified);
    };

    for (const wording of [backendWording, "Uncaught Error: Failed to parse cursor"]) {
      const sentence = wording.replace(/^Uncaught (?:Convex)?Error: /u, "");

      // The core's code throws the backend's words: its throw site is its first frame.
      assert.deepInclude(
        failedAs({ error: `Uncaught Error: ${sentence}\n${thrownFrame}` }),
        { outcome: "failed", reason: "threw", code: null },
        wording,
      );
      // A caller's text, frames and all, as the whole message the core's code throws.
      assert.deepInclude(
        failedAs({ error: `${wording}\n${forgedFrame}\n${thrownFrame}` }),
        { outcome: "failed", code: null },
        wording,
      );
      // A caller's text, as a value the backend quotes when it refuses the arguments.
      assert.deepInclude(
        failedAs({
          error: `ArgumentValidationError: Value does not match validator.\nPath: .cursor\nValue: ${JSON.stringify(wording)}\n`,
        }),
        { outcome: "refused", code: "invalid_args" },
        wording,
      );
    }

    // A stale cursor in a call an action made is the core's own, and so is the action's error.
    assert.deepInclude(failedAs({ caller: "Action", parentExecutionId: "an action" }), {
      outcome: "failed",
      reason: "uncaught",
      code: null,
    });
    assert.deepInclude(
      failedAs({ udfType: "Action", error: `Uncaught ConvexError: ${error ?? ""}` }),
      { outcome: "failed", code: null },
    );
  });

  it("fails a write conflict the backend gave up retrying, without its text", () => {
    assert.deepInclude(line("failedConflict"), {
      outcome: "failed",
      reason: "write_conflict",
      error: null,
      at: null,
      retrying: false,
      runs: null,
    });
  });

  it("writes the runs of a cron the backend skipped after an outage as one INFO line, not a failure", () => {
    for (const [name, fn, runs] of [
      ["cronRunsSkippedAfterStop", "core/jobs/leases:releaseExpired", 4],
      ["cronRunsSkippedAfterPause", "core/together/presence:sweep", 3],
    ] as const) {
      const written = line(name);

      assert.deepInclude(
        written,
        {
          outcome: "skipped",
          function: fn,
          kind: "mutation",
          caller: "cron",
          signedOut: false,
          runs,
          code: null,
          reason: null,
          error: null,
          at: null,
        },
        name,
      );
      assert.strictEqual(levelOf(written), "Info", name);
    }
  });

  it("keeps a skip's class for its words from another caller, changed, or with more around them", () => {
    const skip = entry("cronRunsSkippedAfterStop");
    const words = skip.error ?? "";

    const classes = [
      { ...skip, caller: "SyncWorker", identityType: "user" },
      { ...skip, caller: "Scheduler" },
      { ...skip, error: `${words}more` },
      { ...skip, error: `Uncaught Error: ${words}` },
      { ...skip, error: words.replace("Skipping 4", "Skipping 0") },
      { ...skip, error: words.replace("of job", "of a job") },
    ].map((changed) => {
      const written = Option.getOrThrow(classify(changed, SLOW_MS, FUNCTIONS));

      return [written.outcome, written.runs];
    });

    assert.deepStrictEqual(classes, [
      ["failed", null],
      ["failed", null],
      ["failed", null],
      ["failed", null],
      ["failed", null],
      ["failed", null],
    ]);
  });

  it("writes no failure for an HTTP action whose caller hung up, and a slow line when slow", () => {
    // The backend's own words for it (`ClientDisconnect` in convex-backend), on the captured HTTP
    // action as a signed-in caller: the core's routes answer in about a millisecond, so no caller
    // of them hangs up in time to capture one.
    const hungUp = {
      ...entry("httpAction"),
      identityType: "user",
      error: "Client disconnected\n",
    };

    assert.isTrue(Option.isNone(classify(hungUp, SLOW_MS, FUNCTIONS)));
    assert.deepInclude(
      Option.getOrThrow(classify({ ...hungUp, executionTime: 2 }, SLOW_MS, FUNCTIONS)),
      {
        outcome: "slow",
        reason: null,
      },
    );
    assert.deepInclude(
      Option.getOrThrow(classify({ ...hungUp, caller: "SyncWorker" }, SLOW_MS, FUNCTIONS)),
      { outcome: "failed", reason: "backend" },
    );
  });

  it("names a function or route the core does not have unknown", () => {
    assert.strictEqual(line("unmatchedRoute", 0).function, UNKNOWN_FUNCTION);
    assert.strictEqual(line("httpAction", 0).function, "GET /.well-known/jwks.json");

    const deployed = Option.getOrThrow(
      classify(entry("unknownFunction"), SLOW_MS, new Set(["music/library:zqxmarkfunction"])),
    );

    assert.strictEqual(deployed.function, "music/library:zqxmarkfunction");
  });

  it("keeps a request id only in the backend's form, which a caller's header may give", () => {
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

    assert.deepInclude(Option.getOrThrow(added), {
      caller: "other",
      identity: "other",
      signedOut: true,
      error: null,
    });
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

describe("settle", () => {
  it("settles a call a signed-out action made as signed out once the action shows", () => {
    const together = settled(["signInBadRefreshStore", "signInBadRefresh"]);

    assert.deepStrictEqual(together.waiting, []);
    assert.deepStrictEqual(
      together.lines.map((written) => [written.function, written.caller, written.signedOut]),
      [
        ["auth:store", "action", true],
        ["auth:signIn", "httpApi", true],
      ],
    );
    assert.isTrue(together.lines.every((written) => levelOf(written) === "Warn"));

    const first = settled(["signInBadRefreshStore"]);

    assert.deepStrictEqual(first.lines, []);
    assert.lengthOf(first.waiting, 1);

    const later = settle(
      first.waiting,
      [entry("signInBadRefresh")],
      SLOW_MS,
      FUNCTIONS,
      fixtures.signInBadRefresh.timestamp * 1000,
    );

    assert.deepStrictEqual(later, together);
  });

  it("settles the calls of a scheduled action as the core's own, keeping the message", () => {
    const failed = settled(["scheduledFailedInner", "scheduledFailed"]);

    assert.deepStrictEqual(
      failed.lines.map((written) => ({
        function: written.function,
        caller: written.caller,
        identity: written.identity,
        signedOut: written.signedOut,
        level: levelOf(written),
        error: written.error,
        at: written.at,
      })),
      [
        {
          function: "core/limitsProbe:seed",
          caller: "action",
          identity: "unknown",
          signedOut: false,
          level: "Error",
          error: "Error: seed adds 1 to 8000 rows; got 0",
          at: "core/limitsProbe.ts:34:4",
        },
        {
          function: "core/limitsProbe:seedFromAction",
          caller: "scheduler",
          identity: "unknown",
          signedOut: false,
          level: "Error",
          error: "Error: seed adds 1 to 8000 rows; got 0",
          at: "core/limitsProbe.ts:34:4",
        },
      ],
    );

    const slow = settled(["scheduledSlowInner", "scheduledSlow"]);

    assert.deepStrictEqual(
      slow.lines.map((written) => [written.function, written.outcome, written.signedOut]),
      [
        ["core/limitsProbe:seed", "slow", false],
        ["core/limitsProbe:seedFromAction", "slow", false],
      ],
    );
    assert.deepStrictEqual(
      slow.lines.map((written) => written.elapsedMs),
      [2716, 4420],
    );
  });

  it("settles every call a sign-in makes as signed out, whatever identity the caller holds", () => {
    for (const name of [
      "signInAsMemberUnknownProvider",
      "signInAsMemberRefused",
      "signInEndedSession",
    ] as const) {
      const written = line(name);

      assert.deepInclude(
        written,
        { function: "auth:signIn", identity: "user", signedOut: true, error: null, at: null },
        name,
      );
      assert.notStrictEqual(levelOf(written), "Error", name);
    }

    const chain = settled(["signInAsMemberBadRefreshStore", "signInAsMemberBadRefresh"]);

    assert.deepStrictEqual(
      chain.lines.map((written) => [
        written.function,
        written.identity,
        written.signedOut,
        levelOf(written),
      ]),
      [
        ["auth:store", "user", true, "Warn"],
        ["auth:signIn", "user", true, "Warn"],
      ],
    );

    // A provider's own call fails under a sign-in from a signed-in socket: the sign-in decides.
    const refusedBy = entry("refusedRunByAction");

    const signIn = settled(["signInPasswordParse", "signInPassword"]).lines;

    assert.deepStrictEqual(signIn, []);

    const provider = settle(
      [],
      [
        { ...entry("signInPasswordParse"), identityType: "user", error: refusedBy.error },
        { ...entry("signInPassword"), identityType: "user" },
      ],
      SLOW_MS,
      FUNCTIONS,
      fixtures.signInPassword.timestamp * 1000,
    );

    assert.deepInclude(provider.lines[0], {
      outcome: "refused",
      caller: "action",
      identity: "user",
      signedOut: true,
      at: null,
    });

    // The same refusal in a chain a member began is theirs.
    const member = settled(["refusedRunByAction", "refusedAction"]);

    assert.deepStrictEqual(
      member.lines.map((written) => [written.function, written.signedOut]),
      [
        ["core/auth/caller:check", false],
        ["core/accounts/invites:create", false],
      ],
    );
  });

  it("settles a line as signed out when its chain's start never shows", () => {
    const endedAt = fixtures.scheduledFailedInner.timestamp * 1000;

    const held = settle([], [entry("scheduledFailedInner")], SLOW_MS, FUNCTIONS, endedAt + 1000);

    assert.deepStrictEqual(held.lines, []);

    const late = settle(held.waiting, [], SLOW_MS, FUNCTIONS, endedAt + ROOT_WAIT_MS);

    assert.deepStrictEqual(late.waiting, []);
    assert.deepInclude(late.lines[0], { signedOut: true, error: null, at: null, reason: "threw" });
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
    "Invalid arguments provided",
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

const CAPTURED_MARKERS =
  /zqxmark[a-z]*|zqxma<redacted>fresh|tx75pmszmfbw8w7zqzyetmkg2n8kvk2b|(?<=Value: ")x(?=")/gu;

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

describe("no line holds words a caller wrote", () => {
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

/** Every caller name the backend writes, and one it might add. */
const BACKEND_CALLERS = [
  "SyncWorker",
  "HttpApi",
  "Tester",
  "HttpEndpoint",
  "Cron",
  "Scheduler",
  "Action",
  "Replica",
] as const;

/** Every identity tag the backend writes, and one it might add. */
const IDENTITY_TAGS = [
  "user",
  "instance_admin",
  "system",
  "unknown",
  "member_acting_user",
  "team_acting_user",
  "operator",
] as const;

const SIGNED_IN_TAGS: ReadonlySet<string> = new Set([
  "user",
  "instance_admin",
  "system",
  "member_acting_user",
  "team_acting_user",
]);

/**
 * The rule, as the docs say it: begun by a sign-in entry point, or from outside the core's own
 * crons and schedule, not signed in.
 */
const signedOutChain = (caller: string, identity: string, startedWith: string): boolean =>
  (FUNCTIONS.has(startedWith) && startedWith.startsWith("auth:")) ||
  (caller !== "Cron" && caller !== "Scheduler" && !SIGNED_IN_TAGS.has(identity));

const CAPTURED_ERRORS = [...new Set(FIXTURES.map((name) => entry(name).error))];

/** One call of a chain: what it is, what it says, and how long it took. */
const call = fc.record({
  udfType: fc.constantFrom("Query", "Mutation", "Action", "HttpAction"),
  identifier: fc.constantFrom(...FUNCTIONS, "zqxmark/made:up"),
  error: fc.oneof(fc.constantFrom(...CAPTURED_ERRORS), callerText, markedText),
  slow: fc.boolean(),
  willRetry: fc.boolean(),
});

/**
 * A call the backend started from `caller` as `identity`, and the calls its actions made: each a
 * call of the one before when `nested`, else of the first. The log writes a chain's calls before
 * the call that began it (`made first`); a chain may also show its first call before the calls it
 * made, or lose it, as a log that dropped calls does.
 */
const chain = fc.record({
  caller: fc.constantFrom(...BACKEND_CALLERS),
  identity: fc.constantFrom(...IDENTITY_TAGS),
  first: call,
  made: fc.array(call, { maxLength: 3 }),
  nested: fc.boolean(),
  order: fc.constantFrom("made first", "first first", "first lost"),
});

type Chain = typeof chain extends fc.Arbitrary<infer A> ? A : never;

/** `chains` as the log writes them, each in its `order`. */
const entriesOf = (chains: ReadonlyArray<Chain>): ReadonlyArray<ReadonlyArray<Completion>> =>
  chains.map(({ caller, identity, first, made, nested, order }, index) => {
    const requestId = index.toString(16).padStart(16, "0");

    const asEntry = (
      { udfType, identifier, error, slow, willRetry }: typeof first,
      position: number,
      parent: string | null,
    ): Completion => ({
      ...entry("action"),
      udfType,
      identifier,
      error,
      willRetry,
      caller: parent === null ? caller : "Action",
      identityType: identity,
      executionTime: slow ? 2 : 0.001,
      requestId,
      executionId: `${requestId}-${String(position)}`,
      parentExecutionId: parent,
    });

    const madeEntries = made.map((inner, position) =>
      asEntry(inner, position + 1, `${requestId}-${String(nested && position > 0 ? position : 0)}`),
    );

    const madeOrder = nested ? madeEntries.toReversed() : madeEntries;
    const firstEntry = asEntry(first, 0, null);

    return Match.value(order).pipe(
      Match.when("made first", () => [...madeOrder, firstEntry]),
      Match.when("first first", () => [firstEntry, ...madeEntries]),
      Match.when("first lost", () => madeOrder),
      Match.exhaustive,
    );
  });

/**
 * The chains' calls in one log order that keeps each chain's own order, `picks` choosing which
 * chain writes next, each a second after the last.
 */
const interleave = (
  chains: ReadonlyArray<ReadonlyArray<Completion>>,
  picks: ReadonlyArray<number>,
): ReadonlyArray<Completion> => {
  const queues = chains.map((calls) => [...calls]);
  const order: Array<Completion> = [];

  for (const pick of [...picks, ...Array.from({ length: queues.flat().length }, () => 0)]) {
    const open = queues.filter((queue) => queue.length > 0);
    const next = open[pick % Math.max(open.length, 1)]?.shift();

    if (next !== undefined) order.push({ ...next, timestamp: 1_800_000_000 + order.length });
  }

  return order;
};

/**
 * `entries` cut into pages at `cuts`, settled page after page as the follower reads them, then once
 * more with no new calls after `ROOT_WAIT_MS`, when every line still waiting is settled.
 */
const settleInPages = (entries: ReadonlyArray<Completion>, cuts: ReadonlyArray<number>) => {
  const ends = [...new Set(cuts.map((cut) => cut % (entries.length + 1))), entries.length].toSorted(
    (left, right) => left - right,
  );

  const read = ends.reduce<{
    lines: ReadonlyArray<CallLine>;
    waiting: ReadonlyArray<Waiting>;
    from: number;
  }>(
    (soFar, end) => {
      const page = entries.slice(soFar.from, end);
      const now = (page.at(-1)?.timestamp ?? 1_800_000_000) * 1000;
      const next = settle(soFar.waiting, page, SLOW_MS, FUNCTIONS, now);

      return { lines: [...soFar.lines, ...next.lines], waiting: next.waiting, from: end };
    },
    { lines: [], waiting: [], from: 0 },
  );

  const last = (entries.at(-1)?.timestamp ?? 1_800_000_000) * 1000;
  const late = settle(read.waiting, [], SLOW_MS, FUNCTIONS, last + ROOT_WAIT_MS);

  return { lines: [...read.lines, ...late.lines], waiting: late.waiting };
};

describe("who made a call decides its line", () => {
  it("never writes a signed-out caller's line at ERROR, and only theirs signed out", () => {
    fc.assert(
      fc.property(
        fc.array(chain, { minLength: 1, maxLength: 6 }),
        fc.array(fc.nat(), { maxLength: 30 }),
        fc.array(fc.nat(), { maxLength: 6 }),
        (chains, picks, cuts) => {
          const entries = interleave(entriesOf(chains), picks);
          const { lines, waiting } = settleInPages(entries, cuts);

          assert.deepStrictEqual(waiting, [], "every line settles, its chain's start shown or not");
          assert.strictEqual(
            lines.length,
            entries.filter((written) => Option.isSome(classify(written, SLOW_MS, FUNCTIONS)))
              .length,
            "every call that gets a line gets one",
          );

          for (const written of lines) {
            const from = chains[Number.parseInt(written.requestId ?? "", 16)];

            assert.isDefined(from);

            const signedOut = signedOutChain(from.caller, from.identity, from.first.identifier);

            // A chain whose first call shows after the calls it made is settled by it; one that
            // shows it first or loses it settles the calls it made as signed out.
            if (from.order === "made first") assert.strictEqual(written.signedOut, signedOut);
            else if (signedOut) assert.isTrue(written.signedOut);

            if (written.signedOut) {
              assert.notStrictEqual(levelOf(written), "Error");
              assert.isNull(written.error);
              assert.isNull(written.at);
            }
          }
        },
      ),
      { numRuns: 1000 },
    );
  });
});

const budgetSpec = fc.record({
  outcome: fc.constantFrom("failed", "refused", "slow"),
  function: fc.constantFrom("core/a:b", "core/c:d", "music/e:f", UNKNOWN_FUNCTION),
  code: fc.constantFrom(null, "forbidden", "unauthenticated", "invalid_args"),
  at: fc.nat({ max: 600_000 }),
});

type BudgetSpec = typeof budgetSpec extends fc.Arbitrary<infer A> ? A : never;

const byTime = (left: CallLine, right: CallLine): number => left.endedAt - right.endedAt;

/** `written` as a call of `fn`. */
const named = (written: CallLine, fn: string): CallLine => ({ ...written, function: fn });

const specLine = (spec: BudgetSpec, signedOut: boolean): CallLine => ({
  ...budgetLine(spec.outcome, spec.function, spec.code, signedOut),
  endedAt: spec.at,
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
      rest: [],
      signedOut: [],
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

  it("holds each outcome to its own share of 90 lines at once", () => {
    const budget = makeCallBudget();

    const written = (["failed", "refused", "slow", "skipped"] as const).map(
      (outcome) =>
        Array.from({ length: 200 }, (_, index) =>
          budget.allow(budgetLine(outcome, `core/f:g${String(index)}`), 0),
        ).filter(Boolean).length,
    );

    assert.deepStrictEqual(written, [40, 30, 10, 10]);

    const report = budget.drain();

    assert.strictEqual(report.keys.length, SUPPRESSED_LINES_MAX);
    assert.deepStrictEqual(report.rest, [
      {
        outcome: "failed",
        functions: 160 - SUPPRESSED_LINES_MAX,
        calls: 160 - SUPPRESSED_LINES_MAX,
      },
      { outcome: "slow", functions: 190, calls: 190 },
      { outcome: "refused", functions: 170, calls: 170 },
      { outcome: "skipped", functions: 190, calls: 190 },
    ]);
  });

  it("counts the rest by outcome and distinct function, each count at its own outcome's level", () => {
    const budget = makeCallBudget();

    for (const index of Array.from({ length: 300 }, (_, at) => at)) {
      budget.allow(budgetLine("refused", `core/f:g${String(index)}`, "forbidden"), 0);
    }

    for (const index of Array.from({ length: 60 }, (_, at) => at)) {
      budget.allow(budgetLine("failed", `core/f:broken${String(index)}`), 0);
    }

    for (const index of Array.from({ length: SUPPRESSED_LINES_MAX }, (_, at) => at)) {
      budget.allow(budgetLine("refused", `core/f:top${String(index)}`, "forbidden"), 0);
      budget.allow(budgetLine("refused", `core/f:top${String(index)}`, "forbidden"), 0);
    }

    for (const code of ["pending", "unauthenticated", "invalid_cursor"] as const) {
      budget.allow(budgetLine("refused", "music/queue:list", code), 0);
    }

    const { keys, rest } = budget.drain();

    assert.isTrue(keys.every((key) => key.function.startsWith("core/f:top")));
    assert.deepStrictEqual(
      rest.map(({ outcome, functions, calls }) => [outcome, functions, calls]),
      [
        ["failed", 20, 20],
        ["refused", 300 - 30 + 1, 300 - 30 + 3],
      ],
    );

    assert.deepStrictEqual(
      rest.map((group) => [group.outcome, group.calls, levelOf({ ...group, signedOut: false })]),
      [
        ["failed", 20, "Error"],
        ["refused", 300 - 30 + 3, "Info"],
      ],
    );
  });

  it("leaves a signed-in, a service, a cron, and a scheduled failure their lines in a signed-out flood", () => {
    const budget = makeCallBudget();

    const signedOutKinds = [
      line("signInUnknownProvider"),
      line("wsInvalidSignedOut"),
      line("unknownFunction"),
      Option.getOrThrow(
        classify(
          { ...entry("slowMutation"), caller: "SyncWorker", identityType: "unknown" },
          SLOW_MS,
          FUNCTIONS,
        ),
      ),
      ...settled(["signInBadRefreshStore", "signInBadRefresh"]).lines,
    ];

    const flood = Array.from({ length: 110 }, (_, index) =>
      signedOutKinds.map((kind) => named(kind, `music/f${String(index)}:list`)),
    ).flat();

    const written = flood.filter((flooding) => budget.allow(flooding, 0));

    const failures = [
      Option.getOrThrow(
        classify(
          { ...entry("failedThrow"), caller: "SyncWorker", identityType: "user" },
          SLOW_MS,
          FUNCTIONS,
        ),
      ),
      line("failedThrow"),
      Option.getOrThrow(
        classify({ ...entry("cron"), error: entry("failedThrow").error }, SLOW_MS, FUNCTIONS),
      ),
      ...settled(["scheduledFailedInner", "scheduledFailed"]).lines,
    ];

    assert.isTrue(flood.every((flooding) => flooding.signedOut));
    assert.deepStrictEqual(
      failures.map((failure) => [failure.caller, failure.identity, failure.signedOut]),
      [
        ["client", "user", false],
        ["httpApi", "instance_admin", false],
        ["cron", "unknown", false],
        ["action", "unknown", false],
        ["scheduler", "unknown", false],
      ],
    );
    assert.isTrue(failures.every((failure) => budget.allow(failure, 0)));
    assert.isAtMost(written.length, 20);
    assert.isTrue(written.every((flooding) => levelOf(flooding) !== "Error"));

    const report = budget.drain();

    assert.deepStrictEqual(report.keys, []);
    assert.deepStrictEqual(
      report.signedOut.reduce((total, group) => total + group.calls, 0),
      flood.length - written.length,
    );
    assert.deepStrictEqual(
      report.signedOut.map((group) => [group.outcome, levelOf({ ...group, signedOut: true })]),
      [
        ["failed", "Warn"],
        ["slow", "Warn"],
        ["refused", "Info"],
      ],
    );
  });

  it("never lets a signed-out line change whether another line is written", () => {
    fc.assert(
      fc.property(fc.array(budgetSpec), fc.array(budgetSpec), (others, signedOut) => {
        const trusted = others.map((spec) => specLine(spec, false)).toSorted(byTime);

        const together = [...trusted, ...signedOut.map((spec) => specLine(spec, true))].toSorted(
          byTime,
        );

        const alone = makeCallBudget();
        const mixed = makeCallBudget();
        const aloneWritten = trusted.map((other) => alone.allow(other, other.endedAt));

        const mixedWritten = together.flatMap((other) => {
          const allowed = mixed.allow(other, other.endedAt);

          return other.signedOut ? [] : [allowed];
        });

        assert.deepStrictEqual(mixedWritten, aloneWritten);

        const { keys, rest } = mixed.drain();
        const aloneReport = alone.drain();

        assert.deepStrictEqual({ keys, rest }, { keys: aloneReport.keys, rest: aloneReport.rest });
      }),
      { numRuns: 500 },
    );
  });
});

/** A quarter-second span lost at `second`. */
const span = (second: number) =>
  ({
    reason: "buffer_full",
    since: second * 1000,
    until: second * 1000 + 250,
    spans: 1,
    gapMs: 250,
  }) as const;

describe("missed calls", () => {
  it("writes the first span at once, then what follows at most once a minute", () => {
    const budget = makeMissedBudget();

    const written = Array.from({ length: 13 }, (_, second) =>
      budget.note(span(second), second * 1000),
    );

    assert.deepStrictEqual(
      written.map((note) => Option.isSome(note)),
      [true, ...Array.from({ length: 12 }, () => false)],
    );
    assert.deepStrictEqual(
      budget.drain(60_000),
      Option.some({ reason: "buffer_full", since: 1000, until: 12_250, spans: 12, gapMs: 3000 }),
    );
    assert.isTrue(Option.isNone(budget.drain(61_000)), "nothing held twice");
    assert.isTrue(Option.isNone(budget.note(span(70), 70_000)), "within a minute of the report");
    assert.isTrue(Option.isSome(budget.drain(120_000)));
    assert.isTrue(Option.isSome(budget.note(span(200), 200_000)), "after a quiet minute");
  });

  it("keeps a span with no start as one that may reach back to any call", () => {
    const budget = makeMissedBudget();

    budget.note({ reason: "buffer_full", since: 0, until: 100, spans: 1, gapMs: 100 }, 0);
    budget.note({ reason: "cursor_unreadable", since: null, until: 500, spans: 1, gapMs: null }, 1);
    budget.note({ reason: "buffer_full", since: 600, until: 700, spans: 1, gapMs: 100 }, 2);

    assert.deepStrictEqual(
      budget.drain(60_000),
      Option.some({ reason: "cursor_unreadable", since: null, until: 700, spans: 2, gapMs: null }),
    );
  });
});
