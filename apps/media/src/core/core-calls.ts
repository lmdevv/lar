/**
 * The core's calls as its Convex backend logs them (`/api/stream_function_logs`), and which of
 * them the retained log keeps: an unexpected failure, a refusal, a call slower than `slowMs`, and
 * the runs of a cron the backend skipped.
 *
 * Who made a call decides how its line is written, by one rule (`isSignedOut`): a call made from
 * outside by a caller who is not signed in is that caller's own until proven otherwise. Its line
 * is a signed-out line, never `ERROR`, with no message and no source location, and draws on a
 * budget that only signed-out lines share, so nothing a stranger sends takes a line from a call
 * made by a signed-in person, the media service, an admin key, a scheduled function, or a cron.
 *
 * A line holds no words a caller chose, with one exception. A caller chooses a call's arguments,
 * so the values and field names the backend quotes when it refuses them, and the function's name,
 * which the backend logs as given when the core has no such function. So a line keeps closed-set
 * words (the kind, the caller, the identity, a refusal's code, a failure's reason), a function the
 * core has, and a request id of 16 hex characters, which is the caller's own `Convex-Request-Id`
 * header when it sends one. The exception is text read from the error a call raised, which only a
 * line that is not signed out keeps: the message of an `Error` the core's own code threw, which
 * the core may build from a value the call sent, such as a folder or a path, and where in the
 * core's source the call refused or threw (`at`), read from the error's stack frames, which a value
 * with line breaks that an error quotes can imitate. A refusal's message is written for the
 * client, so a refusal line keeps its code and `at` only. What the backend raised itself, such as
 * arguments it refused or a write conflict, keeps a reason and none of its text; a skipped cron
 * keeps how many runs it skipped.
 */
import { Option, Schema } from "effect";
import type { LogLevel } from "effect";

import { makeLimiter } from "../http/rate-limit.ts";
import { redactText } from "../observability.ts";

/** The codes the core's `fail` refuses a call with (`packages/platform/convex/core/lib/errors.ts`). */
const CoreCode = Schema.Literals([
  "unauthenticated",
  "forbidden",
  "rate_limited",
  "invalid_args",
  "not_found",
  "conflict",
  "expired",
  "pending",
  "denied",
]);

/**
 * Why a call was refused: one of the core's codes; `invalid_args` and `unknown_function` for a call
 * the backend refused before the core ran, for arguments its validators refused or for a function
 * the core has none of by that name and kind; or `invalid_cursor`, the backend's answer to a
 * pagination cursor it cannot continue from (`CURSOR_REFUSALS`).
 */
const Code = Schema.Union([CoreCode, Schema.Literals(["unknown_function", "invalid_cursor"])]);

type Code = typeof Code.Type;

/**
 * Why a call failed: `threw`, the core's code threw an `Error`, whose message the line keeps;
 * `invalid_args`, a validator refused the arguments of a call the core made, from an action or the
 * scheduler; `unknown_function`, the core called a function it has none of by that name and kind;
 * `write_conflict`, a mutation's reads or writes changed under it on every retry; `timeout`, the
 * call ran past the backend's time limit; `uncaught`, another JavaScript error, such as a
 * `TypeError` or a database call the backend refused; `backend`, the backend failed the call
 * outside the core's code.
 */
const Reason = Schema.Literals([
  "threw",
  "invalid_args",
  "unknown_function",
  "write_conflict",
  "timeout",
  "uncaught",
  "backend",
]);

type Reason = typeof Reason.Type;

/**
 * Refusals clients meet as part of the protocol, not as a problem: a session that ended
 * (`unauthenticated`, after which the client signs in again, and every subscription it held reruns
 * and is refused the same way), a device code nobody approved yet (`pending`, which the
 * signing-in device asks about every few seconds), and a page of a list that changed under the
 * client (`invalid_cursor`, after which the client lists it again from the top, as the music apps
 * do whenever an album replaces the queue). They get the smaller `ROUTINE_BUDGET`.
 */
const ROUTINE_CODES: ReadonlySet<Code> = new Set(["unauthenticated", "pending", "invalid_cursor"]);

/** What ran a call; `other` for a name of the backend's this does not know. */
const Caller = Schema.Literals([
  "client",
  "httpApi",
  "dashboard",
  "http",
  "cron",
  "scheduler",
  "action",
  "other",
]);

type Caller = typeof Caller.Type;

/** What ran a call, by the backend's name for it (`FunctionCaller` in convex-backend). */
const CALLERS: ReadonlyMap<string, Caller> = new Map<string, Caller>([
  // A client's WebSocket: the apps, the CLI's subscriptions, the media service.
  ["SyncWorker", "client"],
  // `/api/query`, `/api/mutation`, `/api/action`, and `/api/function`, as `convex run` calls.
  ["HttpApi", "httpApi"],
  ["Tester", "dashboard"],
  // The request an HTTP action serves.
  ["HttpEndpoint", "http"],
  ["Cron", "cron"],
  ["Scheduler", "scheduler"],
  // `ctx.runQuery`, `ctx.runMutation`, or `ctx.runAction` inside an action.
  ["Action", "action"],
]);

/** Callers outside the core, whose malformed calls are their own mistake, not the core's. */
const OUTSIDE_CALLERS: ReadonlySet<Caller> = new Set(["client", "httpApi", "dashboard", "http"]);

/** Who a call ran as, by the backend's tag for it (`InertIdentity` in convex-backend). */
const IDENTITIES = [
  "user",
  "instance_admin",
  "system",
  "unknown",
  "member_acting_user",
  "team_acting_user",
] as const;

const Identity = Schema.Literals([...IDENTITIES, "other"]);

type Identity = typeof Identity.Type;

/**
 * The identities the backend gives a caller it found signed in: a person's session, an admin key
 * (the media service's own and `convex run`), or the backend itself. It tags a caller with no
 * session, or one it could not read, `unknown`, as it tags a cron and a scheduled function.
 */
const SIGNED_IN: ReadonlySet<Identity> = new Set([
  "user",
  "instance_admin",
  "system",
  "member_acting_user",
  "team_acting_user",
]);

/** What the core starts on its own: a cron and a function it scheduled. */
const STARTED_BY_THE_CORE: ReadonlySet<Caller> = new Set(["cron", "scheduler"]);

/**
 * The module of the core's sign-in entry points (`convex/auth.ts`): `auth:signIn`, `auth:signOut`,
 * and the `auth:store` and `auth:libraryStore` they run. A line names a function only when the
 * backend's own list has it, so a name in this module is one of these.
 */
const SIGN_IN_MODULE = "auth:";

/**
 * The rule: whether a call is a signed-out caller's own. It is when its chain began with a sign-in
 * entry point (`startedWith`, a function of `SIGN_IN_MODULE`), whatever identity the caller holds,
 * since signing in takes what anyone sends, a share-link guest or a session that just ended among
 * them; and when the backend found its caller not signed in (`identity` is not a signed-in one)
 * and the core did not start it: `started`, what began the call's chain, is anything but a cron or
 * the scheduler, such as a client's WebSocket, the HTTP API, or a request to an HTTP action, or a
 * caller the backend names that this does not know. A call an action made runs with the action's
 * identity, and its chain began with the call that started the first action, so every call
 * `auth:signIn` makes is signed out and a call a scheduled action made is not. Whatever its outcome
 * and whatever the backend wrote, a signed-out call's line is written below `ERROR` (`levelOf`),
 * keeps no message and no `at` (`settled`), and draws on the signed-out budget alone
 * (`makeCallBudget`).
 */
const isSignedOut = (started: Caller, identity: Identity, startedWith: string): boolean =>
  startedWith.startsWith(SIGN_IN_MODULE) ||
  (!STARTED_BY_THE_CORE.has(started) && !SIGNED_IN.has(identity));

const KINDS = {
  Query: "query",
  Mutation: "mutation",
  Action: "action",
  HttpAction: "httpAction",
} as const;

const Kind = Schema.Literals(["query", "mutation", "action", "httpAction"]);

/** One finished call or attempt, as the function log's `Completion` entry carries it. */
export const Completion = Schema.Struct({
  kind: Schema.Literal("Completion"),
  udfType: Schema.Literals(["Query", "Mutation", "Action", "HttpAction"]),
  /** The function as the caller named it, or an HTTP action's method and path. */
  identifier: Schema.String,
  caller: Schema.String,
  identityType: Schema.String,
  /** When the entry was logged, in seconds since the epoch. */
  timestamp: Schema.Finite,
  /** The call's wall time in the backend, in seconds, database work included. */
  executionTime: Schema.Finite,
  error: Schema.NullOr(Schema.String),
  /**
   * True for an attempt the backend runs again, such as a mutation that met a write conflict; the
   * call's outcome is its last attempt's.
   */
  willRetry: Schema.Boolean,
  /**
   * The id a client's error names (`[Request ID: …] Server Error`); a call's retries and the calls
   * an action made share it.
   */
  requestId: Schema.String,
  /** The backend's own id for this entry. */
  executionId: Schema.String,
  /**
   * For a call an action made, the action's `executionId`. The backend logs the action after every
   * call it made, when the action ends.
   */
  parentExecutionId: Schema.NullOr(Schema.String),
});

export type Completion = typeof Completion.Type;

/**
 * The functions the core has, as the function log names them: `core/accounts/users:create`, or
 * an HTTP action's `GET /.well-known/jwks.json`.
 */
export type FunctionNames = ReadonlySet<string>;

/** What a line names in place of a function the core does not have. */
export const UNKNOWN_FUNCTION = "unknown";

const Outcome = Schema.Literals(["failed", "refused", "slow", "skipped"]);

/**
 * Which kind of line a call gets: `skipped` for runs of a cron the backend skipped, which ran
 * nothing (`BACKEND_ENDED`).
 */
type Outcome = typeof Outcome.Type;

/** One kept call: its outcome and the line's annotations. */
export const CallLine = Schema.Struct({
  outcome: Outcome,
  /** A function the core has, or `UNKNOWN_FUNCTION`. */
  function: Schema.String,
  kind: Kind,
  caller: Caller,
  identity: Identity,
  /** Whether the call is a signed-out caller's own (`isSignedOut`). */
  signedOut: Schema.Boolean,
  /**
   * How long the backend ran the function, the log's `executionTime`; the time the call spent on
   * the network or waiting to run is not in it.
   */
  elapsedMs: Schema.Finite,
  /** When the backend logged the call, in milliseconds since the epoch. */
  endedAt: Schema.Finite,
  /**
   * The request's id in the backend's form, 16 hex characters: the backend's own, or the caller's
   * `Convex-Request-Id` header when it sent one of that form; null for a header of another form.
   */
  requestId: Schema.NullOr(Schema.String),
  /** Why the call was refused, on a refused line and a slow line of a refused call. */
  code: Schema.NullOr(Code),
  /** Why the call failed, on a failed line. */
  reason: Schema.NullOr(Reason),
  /**
   * The message of the `Error` the core's code threw, redacted and bounded; null otherwise, and on
   * a signed-out line.
   */
  error: Schema.NullOr(Schema.String),
  /**
   * Where in the core's source the call refused or threw, such as `core/auth/caller.ts:96:32`;
   * null when the error names no frame in the core, and on a signed-out line.
   */
  at: Schema.NullOr(Schema.String),
  /** True for an attempt the backend runs again, which only a slow line reports. */
  retrying: Schema.Boolean,
  /** How many runs of a cron the backend skipped, on a skipped line. */
  runs: Schema.NullOr(Schema.Int),
});

export type CallLine = typeof CallLine.Type;

const LEVELS: Readonly<Record<Outcome, LogLevel.Severity>> = {
  failed: "Error",
  refused: "Info",
  slow: "Warn",
  skipped: "Info",
};

const SIGNED_OUT_LEVELS: Readonly<Record<Outcome, LogLevel.Severity>> = {
  failed: "Warn",
  refused: "Info",
  slow: "Warn",
  skipped: "Info",
};

/** The level a line of `outcome` is written at: a signed-out caller's never `Error`. */
export const levelOf = ({
  outcome,
  signedOut,
}: Pick<CallLine, "outcome" | "signedOut">): LogLevel.Severity =>
  (signedOut ? SIGNED_OUT_LEVELS : LEVELS)[outcome];

/** The most characters of an error message a line keeps, after redaction. */
export const MESSAGE_MAX = 300;

/** A request id in the backend's form: 8 random bytes, or a hash cut to as many, in hex. */
const BACKEND_REQUEST_ID = /^[0-9a-f]{16}$/u;

/**
 * A stack frame the backend writes from the frame's data: whether it is an `await` further up the
 * stack, and its source location with any leading `../` removed.
 */
const FRAME = /^\s+at (async )?(?:[^(]*\()?(?:\.\.\/)*([^()\s]+:\d+:\d+)\)?\s*$/u;

/**
 * The backend's answers to a pagination cursor it cannot continue from, each the whole first line
 * of the error it raises from the database call the core awaited: a cursor from another query,
 * such as a page a client follows after the list under it changed, which the backend raises as a
 * `ConvexError` the client recognises and answers by listing from the top again; and a cursor that
 * does not parse. The core never throws a `ConvexError` with a string (its `fail` throws an
 * object), and what the core's code throws carries its own frame first, so text the core's code or
 * a caller writes cannot take either form (`verdictOf`).
 */
const CURSOR_REFUSALS: ReadonlySet<string> = new Set([
  "Uncaught ConvexError: InvalidCursor: Tried to run a query starting from a cursor, but it looks like this cursor is from a different query.",
  "Uncaught Error: Failed to parse cursor",
]);

/** A refusal by the core's `fail`, rethrown unchanged by each action it passed through. */
const CORE_REFUSAL = /^(?:Uncaught (?:Error|ConvexError): )*Uncaught ConvexError: (\{.*\})$/u;

/** An `Error` thrown in JavaScript, rethrown unchanged by each action it passed through. */
const THROWN_ERROR = /^(?:Uncaught Error: )*Uncaught Error: (.+)$/u;

/** The wrappers an error thrown in JavaScript, and each action it passed through, adds. */
const UNCAUGHT_WRAPPERS = /^(?:Uncaught (?:Error: )?)+/u;

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ code: CoreCode })),
);

/**
 * The reasons the backend's own wording gives, matched at its start. Only the reason comes from
 * the match: none of the wording is kept, so wording that matches nothing is still safe. The
 * malformed calls are every shape a signed-in client can send that the pinned backend refuses
 * before the core runs: a validator's refusal, arguments that are not a JSON array on the sync
 * WebSocket (`Invalid arguments provided`), a value nested too deep or a reserved field name, and
 * arguments over the size limit.
 */
const BACKEND_REASONS: ReadonlyArray<readonly [RegExp, Reason]> = [
  [
    /^(?:ArgumentValidationError: |Invalid arguments for |Invalid arguments provided|Arguments for )/u,
    "invalid_args",
  ],
  [/^(?:Could not find public function |Trying to execute )/u, "unknown_function"],
  [/^Documents read from or written to /u, "write_conflict"],
  [/\btimed out\b/u, "timeout"],
];

const backendReason = (message: string): Reason | null =>
  BACKEND_REASONS.find(([wording]) => wording.test(message))?.[1] ?? null;

/** A call the backend ended or never ran while nothing failed (`BACKEND_ENDED`). */
type Ended = { readonly outcome: "skipped"; readonly runs: number } | { readonly outcome: "none" };

/**
 * What the backend writes on its own, outside any function's code, for a call it ended or never
 * ran while nothing failed. Each is matched against the whole error, which the backend writes with
 * one trailing line break, and only from the one caller it comes from; the same words from any
 * other caller, or with anything around them, keep the class `verdictOf` gives them otherwise.
 *
 * - Runs of a cron that fell due while the backend was stopped, paused, or busy, which it skips
 *   when it next runs the cron (`SkippingPastScheduledRuns` in convex-backend), and runs on its
 *   schedule from then on. Nothing ran, so it is no failure: its line says how many runs were
 *   skipped, the only part of the text it keeps. The job id in the text is the cron's own
 *   document id.
 * - An HTTP action whose caller hung up before it answered (`ClientDisconnect`), which the backend
 *   itself logs at info. It writes no line of its own; a slow one still gets a slow line.
 */
const BACKEND_ENDED: ReadonlyArray<
  readonly [Caller, RegExp, (match: RegExpExecArray) => Ended | null]
> = [
  [
    "cron",
    /^Skipping (\d{1,9}) run\(s\) of job [0-9a-z]+ because multiple scheduled runs are in the past\n?$/u,
    (match) => {
      const runs = Number(match[1]);

      return runs > 0 ? { outcome: "skipped", runs } : null;
    },
  ],
  ["http", /^Client disconnected\n?$/u, () => ({ outcome: "none" })],
];

const endedOf = (error: string, caller: Caller): Ended | null => {
  for (const [from, wording, ended] of BACKEND_ENDED) {
    const match = from === caller ? wording.exec(error) : null;

    if (match !== null) return ended(match);
  }

  return null;
};

interface Frame {
  readonly awaited: boolean;
  /** Where the frame is in the core's source, or null outside it. */
  readonly inCore: string | null;
}

const frameOf = (line: string): Frame | null => {
  const match = FRAME.exec(line);
  const location = match?.[2];

  if (location === undefined) return null;

  return {
    awaited: match?.[1] !== undefined,
    inCore: location.startsWith("convex/")
      ? location.slice("convex/".length)
      : location.startsWith("commands/")
        ? location
        : null,
  };
};

/** Where the core's `fail` lives; a refusal's `at` is the first frame outside it. */
const REFUSING_FILE = "core/lib/errors.ts:";

type Verdict =
  | { readonly outcome: "skipped"; readonly runs: number }
  | { readonly outcome: "refused"; readonly code: Code; readonly at: string | null }
  | {
      readonly outcome: "failed";
      readonly reason: Reason;
      readonly error: string | null;
      readonly at: string | null;
    };

/**
 * What an entry's error says. The backend writes an error thrown in JavaScript as `Uncaught `, the
 * error's name and message, then its frames, and an action that passes on the error of a call it
 * ran wraps that whole text in another `Uncaught …`, its own frames after a blank line. Frames are
 * read only from the run of frame and blank lines that ends the text, which follows every message.
 * An error the core's code threw is an `Error` whose message is the first line and whose first
 * frame, on the next, is in the core's own source and not an `await`: a call that failed in the
 * backend surfaces in the core at the `await` that waited for it, behind the runtime's frames,
 * which the backend leaves out, so an error the backend raised from a call the core awaited has
 * only `await` frames, and anything the core's code throws has its throw site, not an `await`,
 * among them. An error the backend raised without running JavaScript, such as arguments it refused
 * before the core ran, has no `Uncaught `. A call the backend ended or never ran while nothing
 * failed (`BACKEND_ENDED`) is skipped, or has no verdict.
 */
const verdictOf = (error: string, caller: Caller): Verdict | null => {
  const ended = endedOf(error, caller);

  if (ended !== null) return ended.outcome === "none" ? null : ended;

  const lines = error.split("\n");
  const first = lines[0] ?? "";

  const framesFrom =
    lines.findLastIndex((line, index) => index === 0 || (line.trim() !== "" && !frameOf(line))) + 1;

  const frames = lines
    .slice(framesFrom)
    .flatMap((line) => Option.toArray(Option.fromNullishOr(frameOf(line))));

  const firstInCore = (skip: (location: string) => boolean = () => false): string | null =>
    frames.find(({ inCore }) => inCore !== null && !skip(inCore))?.inCore ?? null;

  if (!first.startsWith("Uncaught ")) {
    const reason = backendReason(first) ?? "backend";

    return (reason === "invalid_args" || reason === "unknown_function") &&
      OUTSIDE_CALLERS.has(caller)
      ? { outcome: "refused", code: reason, at: null }
      : { outcome: "failed", reason, error: null, at: null };
  }

  const refusal = Option.flatMap(
    Option.fromNullishOr(CORE_REFUSAL.exec(first)?.[1]),
    decodeRefusal,
  );

  if (Option.isSome(refusal)) {
    return {
      outcome: "refused",
      code: refusal.value.code,
      at: firstInCore((location) => location.startsWith(REFUSING_FILE)),
    };
  }

  if (
    CURSOR_REFUSALS.has(first) &&
    OUTSIDE_CALLERS.has(caller) &&
    framesFrom === 1 &&
    frames.length > 0 &&
    frames.every(({ awaited }) => awaited)
  ) {
    return { outcome: "refused", code: "invalid_cursor", at: firstInCore() };
  }

  const message = THROWN_ERROR.exec(first)?.[1];
  const thrownAt = framesFrom === 1 ? frameOf(lines[1] ?? "") : null;

  if (message !== undefined && thrownAt !== null && thrownAt.inCore !== null && !thrownAt.awaited) {
    return {
      outcome: "failed",
      reason: "threw",
      error: redactText(`Error: ${message}`).slice(0, MESSAGE_MAX),
      at: thrownAt.inCore,
    };
  }

  return {
    outcome: "failed",
    reason: backendReason(first.replace(UNCAUGHT_WRAPPERS, "")) ?? "uncaught",
    error: null,
    at: firstInCore(),
  };
};

const callerOf = (entry: Completion): Caller => CALLERS.get(entry.caller) ?? "other";

/** The function `entry` ran, when the core has it, else `UNKNOWN_FUNCTION`. */
const nameOf = (entry: Completion, functions: FunctionNames): string =>
  functions.has(entry.identifier) ? entry.identifier : UNKNOWN_FUNCTION;

/**
 * What began `entry`'s chain, as far as `entry` shows it: its own caller, or `action` for a call
 * an action made, whose chain began with a call the log writes later.
 */
const startedBy = (entry: Completion): Caller =>
  entry.parentExecutionId === null ? callerOf(entry) : "action";

/** `line` as it is written once whether it is a signed-out caller's is settled. */
const settled = (line: CallLine, signedOut: boolean): CallLine => ({
  ...line,
  signedOut,
  error: signedOut ? null : line.error,
  at: signedOut ? null : line.at,
});

/**
 * The line `entry` gets, if any, before whether it is signed out is settled: a failure or a
 * refusal, as `verdictOf` reads its error, otherwise a slow line when it took at least `slowMs`. A
 * slow refusal is a slow line carrying its code. An attempt the backend retries gets only a slow
 * line. A function not in `functions` is named `UNKNOWN_FUNCTION`. Its `signedOut` is what `entry`
 * shows on its own, as if it began its chain.
 */
const lineOf = (
  entry: Completion,
  slowMs: number,
  functions: FunctionNames,
): Option.Option<CallLine> => {
  const elapsedMs = Math.round(entry.executionTime * 1000);
  const slow = elapsedMs >= slowMs;
  const caller = callerOf(entry);
  const verdict = entry.willRetry || entry.error === null ? null : verdictOf(entry.error, caller);

  if (verdict === null && !slow) return Option.none();

  const identity: Identity = IDENTITIES.find((known) => known === entry.identityType) ?? "other";
  const fn = nameOf(entry, functions);

  const outcome: Outcome =
    verdict === null || (verdict.outcome === "refused" && slow) ? "slow" : verdict.outcome;

  const at = verdict?.outcome === "refused" || verdict?.outcome === "failed" ? verdict.at : null;

  return Option.some({
    outcome,
    function: fn,
    kind: KINDS[entry.udfType],
    caller,
    identity,
    signedOut: isSignedOut(startedBy(entry), identity, fn),
    elapsedMs,
    endedAt: entry.timestamp * 1000,
    requestId: BACKEND_REQUEST_ID.test(entry.requestId) ? entry.requestId : null,
    code: verdict?.outcome === "refused" ? verdict.code : null,
    reason: verdict?.outcome === "failed" ? verdict.reason : null,
    error: verdict?.outcome === "failed" ? verdict.error : null,
    at,
    retrying: entry.willRetry,
    runs: verdict?.outcome === "skipped" ? verdict.runs : null,
  });
};

/**
 * The line `entry` gets on its own, if any (`lineOf`), as if it began its chain. `settle` decides a
 * call an action made by the call that began its chain, and settles it as signed out when that
 * call never shows.
 */
export const classify = (
  entry: Completion,
  slowMs: number,
  functions: FunctionNames,
): Option.Option<CallLine> =>
  Option.map(lineOf(entry, slowMs, functions), (line) => settled(line, line.signedOut));

/**
 * A line whose call an action made: whether it is signed out waits for the call that began its
 * chain, which the backend logs after it.
 */
export const Waiting = Schema.Struct({
  /** The line, its message and `at` kept until it is settled. */
  line: CallLine,
  /** The execution it waits for: its call's parent, then that call's parent, up the chain. */
  awaiting: Schema.String,
});

export type Waiting = typeof Waiting.Type;

/**
 * How long a line waits for the call that began its chain: an action runs at most 10 minutes, so
 * that call ends within 10 minutes of any call in its chain. One that never shows, because the log
 * lost it or the backend restarted, leaves its lines signed out.
 */
export const ROOT_WAIT_MS = 11 * 60_000;

/** The most lines that wait at once; past it the oldest is settled as signed out. */
const WAITING_MAX = 10_000;

/** What `settle` decides. */
export interface Settled {
  /** The lines to write, in the order they were settled. */
  readonly lines: ReadonlyArray<CallLine>;
  /** The lines still waiting for the call that began their chain. */
  readonly waiting: ReadonlyArray<Waiting>;
}

/**
 * The lines `completions` settle, after `waiting` from earlier pages, at `now`. Each completion
 * first settles the lines waiting on it: the call that began a chain settles them by `isSignedOut`,
 * from what called it and which function it is, and a call an action made passes them on to wait
 * for its own parent. Then its own line is settled, or waits when an action made its call. A line
 * that has waited `ROOT_WAIT_MS` is settled as signed out, as is one whose chain's first call the
 * log wrote before it.
 */
export const settle = (
  waiting: ReadonlyArray<Waiting>,
  completions: ReadonlyArray<Completion>,
  slowMs: number,
  functions: FunctionNames,
  now: number,
): Settled => {
  const byAwaited = new Map<string, Array<CallLine>>();
  const lines: Array<CallLine> = [];

  const wait = (awaiting: string, more: ReadonlyArray<CallLine>): void => {
    const already = byAwaited.get(awaiting);

    if (already === undefined) byAwaited.set(awaiting, [...more]);
    else already.push(...more);
  };

  for (const held of waiting) wait(held.awaiting, [held.line]);

  for (const entry of completions) {
    const children = byAwaited.get(entry.executionId) ?? [];

    byAwaited.delete(entry.executionId);

    if (entry.parentExecutionId === null) {
      const started = callerOf(entry);
      const startedWith = nameOf(entry, functions);

      lines.push(
        ...children.map((line) => settled(line, isSignedOut(started, line.identity, startedWith))),
      );
    } else if (children.length > 0) {
      wait(entry.parentExecutionId, children);
    }

    const own = lineOf(entry, slowMs, functions);

    if (Option.isSome(own)) {
      if (entry.parentExecutionId === null) {
        lines.push(settled(own.value, own.value.signedOut));
      } else {
        wait(entry.parentExecutionId, [own.value]);
      }
    }
  }

  const held = [...byAwaited]
    .flatMap(([awaiting, waits]) => waits.map((line) => ({ line, awaiting })))
    .toSorted((left, right) => left.line.endedAt - right.line.endedAt);

  const keeps = ({ line }: Waiting, index: number): boolean =>
    now - line.endedAt < ROOT_WAIT_MS && held.length - index <= WAITING_MAX;

  const expired = held.filter((item, index) => !keeps(item, index));

  return {
    lines: [...lines, ...expired.map(({ line }) => settled(line, true))],
    waiting: held.filter(keeps),
  };
};

interface Budget {
  readonly burst: number;
  readonly perSecond: number;
}

/** Lines of one function, outcome, and code: five at once, then one a minute. */
const KEY_BUDGET: Budget = { burst: 5, perSecond: 1 / 60 };

/** Lines of one function and routine code: one, then one every 10 minutes. */
const ROUTINE_BUDGET: Budget = { burst: 1, perSecond: 1 / 600 };

/**
 * Lines of each outcome together, so a flood of one never takes the room of another. A media
 * service start and an admin's ordinary use make a few dozen refusals within minutes, which the
 * refusals' share holds, and a backend back after an outage skips runs of each of the core's six
 * crons at most once. All four together write at most 90 lines at once, then 18 a minute.
 */
const OUTCOME_BUDGETS: Readonly<Record<Outcome, Budget>> = {
  failed: { burst: 40, perSecond: 8 / 60 },
  refused: { burst: 30, perSecond: 6 / 60 },
  slow: { burst: 10, perSecond: 2 / 60 },
  skipped: { burst: 10, perSecond: 2 / 60 },
};

/**
 * Every signed-out line together, of any outcome: 20 at once, then 2 a minute. A sign-in that
 * fails for everyone still shows as a few lines and a count, and a stranger's flood fills only
 * this share.
 */
const SIGNED_OUT_BUDGET: Budget = { burst: 20, perSecond: 2 / 60 };

/**
 * The most `Core.calls_suppressed` lines one report writes for single functions; the rest are
 * counted in at most one more line for each outcome.
 */
export const SUPPRESSED_LINES_MAX = 10;

/** The calls of one function, outcome, and code that got no line of their own. */
export interface Suppressed {
  readonly outcome: Outcome;
  readonly function: string;
  readonly code: Code | null;
  readonly calls: number;
}

/** Calls of one outcome counted together: how many, and of how many functions. */
export interface SuppressedGroup {
  readonly outcome: Outcome;
  readonly functions: number;
  readonly calls: number;
}

/** What one report writes. */
interface SuppressedReport {
  /** The most suppressed keys of calls that are not signed out, the most first. */
  readonly keys: ReadonlyArray<Suppressed>;
  /** The rest of those calls, one group for each outcome, failures first. */
  readonly rest: ReadonlyArray<SuppressedGroup>;
  /** Signed-out calls, one group for each outcome, failures first. */
  readonly signedOut: ReadonlyArray<SuppressedGroup>;
}

/** Budgets that keep a misbehaving client or a failing function from filling the retained log. */
export interface CallBudget {
  /** Whether `line` may be written at `now`; counts it when not. */
  readonly allow: (line: CallLine, now: number) => boolean;
  /** The calls counted since the last report, and forgets them. */
  readonly drain: () => SuppressedReport;
}

/** Outcomes from the most severe: a failure, a slow call, a refusal, then skipped cron runs. */
const BY_SEVERITY: ReadonlyArray<Outcome> = ["failed", "slow", "refused", "skipped"];

/** `keys` in groups, one for each outcome present, the most severe first. */
const groupsOf = (keys: ReadonlyArray<Suppressed>): ReadonlyArray<SuppressedGroup> =>
  BY_SEVERITY.flatMap((outcome) => {
    const of = keys.filter((key) => key.outcome === outcome);

    return of.length === 0
      ? []
      : [
          {
            outcome,
            functions: new Set(of.map((key) => key.function)).size,
            calls: of.reduce((total, key) => total + key.calls, 0),
          },
        ];
  });

/**
 * A fresh budget, with every bucket full. Signed-out lines take from buckets of their own, in a
 * limiter of their own, so how many of them come never changes whether another line is written.
 */
export const makeCallBudget = (): CallBudget => {
  const takeTrusted = makeLimiter();
  const takeSignedOut = makeLimiter();
  const counted = new Map<string, Suppressed>();
  const countedSignedOut = new Map<string, Suppressed>();

  return {
    allow: (line, now) => {
      const key = [line.outcome, line.function, line.code ?? ""].join("\u0000");

      const routine =
        line.outcome === "refused" && line.code !== null && ROUTINE_CODES.has(line.code);

      const keyBudget = routine ? ROUTINE_BUDGET : KEY_BUDGET;

      const wait = line.signedOut
        ? takeSignedOut(
            [
              [key, keyBudget],
              ["signed out", SIGNED_OUT_BUDGET],
            ],
            now,
          )
        : takeTrusted(
            [
              [key, keyBudget],
              [`outcome\u0000${line.outcome}`, OUTCOME_BUDGETS[line.outcome]],
            ],
            now,
          );

      if (Option.isNone(wait)) return true;

      const counts = line.signedOut ? countedSignedOut : counted;

      counts.set(key, {
        outcome: line.outcome,
        function: line.function,
        code: line.code,
        calls: (counts.get(key)?.calls ?? 0) + 1,
      });

      return false;
    },
    drain: () => {
      const all = [...counted.values()].toSorted((left, right) => right.calls - left.calls);
      const signedOut = groupsOf([...countedSignedOut.values()]);

      counted.clear();
      countedSignedOut.clear();

      return {
        keys: all.slice(0, SUPPRESSED_LINES_MAX),
        rest: groupsOf(all.slice(SUPPRESSED_LINES_MAX)),
        signedOut,
      };
    },
  };
};

/**
 * Spans in which calls the follower never read may be lost: why, from the last call read before
 * the first (null when the follower could not read its place) to the first call read after the
 * last, how many spans, and their total length (null when one has no start).
 */
export interface Missed {
  /**
   * `buffer_full`, a page held the backend's whole buffer; `cursor_unreadable`, the follower could
   * not read its saved place and began after the newest call; `cursor_ahead`, its place was ahead
   * of every call the backend held and of the clock, so the backend would log no call after it for
   * as long as the two differ, and it began after the newest call.
   */
  readonly reason: "buffer_full" | "cursor_unreadable" | "cursor_ahead";
  readonly since: number | null;
  readonly until: number;
  readonly spans: number;
  readonly gapMs: number | null;
}

const joinMissed = (held: Missed, next: Missed): Missed => ({
  reason: held.reason === "buffer_full" ? next.reason : held.reason,
  since: held.since === null || next.since === null ? null : Math.min(held.since, next.since),
  until: Math.max(held.until, next.until),
  spans: held.spans + next.spans,
  gapMs: held.gapMs === null || next.gapMs === null ? null : held.gapMs + next.gapMs,
});

/** After a `Core.calls_missed`, the spans that follow are held at least this long. */
const MISSED_EVERY_MS = 60_000;

/**
 * Keeps `Core.calls_missed` to one line at once and then one a minute however long the backend
 * keeps dropping calls: `note` gives the span to write now, or holds it with any held before, and
 * `drain` gives what was held, for the minute's report.
 */
export interface MissedBudget {
  readonly note: (missed: Missed, now: number) => Option.Option<Missed>;
  readonly drain: (now: number) => Option.Option<Missed>;
}

export const makeMissedBudget = (): MissedBudget => {
  let held: Missed | null = null;
  let writtenAt = Number.NEGATIVE_INFINITY;

  return {
    note: (missed, now) => {
      if (held === null && now - writtenAt >= MISSED_EVERY_MS) {
        writtenAt = now;

        return Option.some(missed);
      }

      held = held === null ? missed : joinMissed(held, missed);

      return Option.none();
    },
    drain: (now) => {
      const out = Option.fromNullishOr(held);

      if (held !== null) writtenAt = now;

      held = null;

      return out;
    },
  };
};
