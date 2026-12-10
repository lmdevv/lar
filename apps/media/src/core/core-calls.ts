/**
 * The core's calls as its Convex backend logs them (`/api/stream_function_logs`), and which of
 * them the retained log keeps: an unexpected failure, a refusal, and a call slower than `slowMs`.
 *
 * No line holds text a caller wrote. A caller chooses a call's arguments, so the values and field
 * names the backend quotes when it refuses them; the function's name, which the backend logs as
 * given when the core has no such function; and, over the HTTP API, the request id, which the
 * backend takes from a `Convex-Request-Id` header. So a line keeps only closed-set words (the
 * kind, the caller, the identity, a refusal's code, a failure's reason), a function the core has,
 * a request id in the backend's own form, where in the core's source the call refused or threw
 * (`at`), and the message of an `Error` the core's own code threw. The core never builds such a
 * message from text a caller sent; it can name a number or a document id. A refusal's message is
 * written for the client, which may need what it sent named back (the folder a form marks), so a
 * refusal line keeps its code and `at` only. What the backend raised itself, such as arguments it
 * refused or a write conflict, keeps a reason and none of its text.
 */
import { Option, Schema } from "effect";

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
 * Why a call was refused: one of the core's codes, or `invalid_args` and `unknown_function` for a
 * call the backend refused before the core ran, for arguments its validators refused or for a
 * function the core has none of by that name and kind.
 */
type Code = typeof CoreCode.Type | "unknown_function";

/** Why a call failed. */
type Reason =
  /** The core's code threw an `Error`; the line keeps its message. */
  | "threw"
  /** A validator refused the arguments of a call the core made, from an action or the scheduler. */
  | "invalid_args"
  /** The core called a function it has none of by that name and kind. */
  | "unknown_function"
  /** A mutation's reads or writes changed under it on every retry. */
  | "write_conflict"
  /** The call ran past the backend's time limit. */
  | "timeout"
  /** Another JavaScript error, such as a `TypeError` or a database call the backend refused. */
  | "uncaught"
  /** The backend failed the call outside the core's code. */
  | "backend";

/**
 * Refusals clients meet as part of the protocol, not as a problem: a session that ended
 * (`unauthenticated`, after which the client signs in again, and every subscription it held reruns
 * and is refused the same way) and a device code nobody approved yet (`pending`, which the
 * signing-in device asks about every few seconds). They get the smaller `ROUTINE_BUDGET`.
 */
const ROUTINE_CODES: ReadonlySet<Code> = new Set(["unauthenticated", "pending"]);

/** What ran a call; `other` for a name of the backend's this does not know. */
type Caller =
  | "client"
  | "httpApi"
  | "dashboard"
  | "http"
  | "cron"
  | "scheduler"
  | "action"
  | "other";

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

type Identity = (typeof IDENTITIES)[number] | "other";

const KINDS = {
  Query: "query",
  Mutation: "mutation",
  Action: "action",
  HttpAction: "httpAction",
} as const;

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
  /** The id a client's error names (`[Request ID: …] Server Error`); a call's retries share it. */
  requestId: Schema.String,
});

export type Completion = typeof Completion.Type;

/**
 * The functions the core has, as the function log names them: `core/accounts/users:create`, or
 * an HTTP action's `GET /.well-known/jwks.json`.
 */
export type FunctionNames = ReadonlySet<string>;

/** What a line names in place of a function the core does not have. */
export const UNKNOWN_FUNCTION = "unknown";

/** Which kind of line a call gets. */
export type Outcome = "failed" | "refused" | "slow";

/** One kept call: its outcome and the line's annotations. */
export interface CallLine {
  readonly outcome: Outcome;
  /** A function the core has, or `UNKNOWN_FUNCTION`. */
  readonly function: string;
  readonly kind: (typeof KINDS)[keyof typeof KINDS];
  readonly caller: Caller;
  readonly identity: Identity;
  /**
   * How long the backend ran the function, the log's `executionTime`; the time the call spent on
   * the network or waiting to run is not in it.
   */
  readonly elapsedMs: number;
  /** When the backend logged the call, in milliseconds since the epoch. */
  readonly endedAt: number;
  /** The backend's id for the request, or null when the caller sent one of another form. */
  readonly requestId: string | null;
  /** Why the call was refused, on a refused line and a slow line of a refused call. */
  readonly code: Code | null;
  /** Why the call failed, on a failed line. */
  readonly reason: Reason | null;
  /** The message of the `Error` the core's code threw, redacted and bounded; null otherwise. */
  readonly error: string | null;
  /** Where in the core's source the call refused or threw, such as `core/auth/caller.ts:96:32`. */
  readonly at: string | null;
  /** True for an attempt the backend runs again, which only a slow line reports. */
  readonly retrying: boolean;
}

/** The most characters of an error message a line keeps, after redaction. */
export const MESSAGE_MAX = 300;

/** The backend's own request ids: 8 random bytes, or a hash cut to as many, in hex. */
const BACKEND_REQUEST_ID = /^[0-9a-f]{16}$/u;

/**
 * A stack frame the backend writes from the frame's data: whether it is an `await` further up the
 * stack, and its source location with any leading `../` removed.
 */
const FRAME = /^\s+at (async )?(?:[^(]*\()?(?:\.\.\/)*([^()\s]+:\d+:\d+)\)?\s*$/u;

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
 * the match: none of the wording is kept, so wording that matches nothing is still safe.
 */
const BACKEND_REASONS: ReadonlyArray<readonly [RegExp, Reason]> = [
  [/^(?:ArgumentValidationError: |Invalid arguments for |Arguments for )/u, "invalid_args"],
  [/^(?:Could not find public function |Trying to execute )/u, "unknown_function"],
  [/^Documents read from or written to /u, "write_conflict"],
  [/\btimed out\b/u, "timeout"],
];

const backendReason = (message: string): Reason | null =>
  BACKEND_REASONS.find(([wording]) => wording.test(message))?.[1] ?? null;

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
 * which the backend leaves out. An error the backend raised without running JavaScript, such as
 * arguments it refused before the core ran, has no `Uncaught `.
 */
const verdictOf = (error: string, caller: Caller): Verdict => {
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

/**
 * The line `entry` gets, if any: a failure or a refusal, as `verdictOf` reads its error, otherwise
 * a slow line when it took at least `slowMs`. A slow refusal is a slow line carrying its code. An
 * attempt the backend retries gets only a slow line. A function not in `functions` is named
 * `UNKNOWN_FUNCTION`.
 */
export const classify = (
  entry: Completion,
  slowMs: number,
  functions: FunctionNames,
): Option.Option<CallLine> => {
  const elapsedMs = Math.round(entry.executionTime * 1000);
  const slow = elapsedMs >= slowMs;
  const caller: Caller = CALLERS.get(entry.caller) ?? "other";
  const verdict = entry.willRetry || entry.error === null ? null : verdictOf(entry.error, caller);

  if (verdict === null && !slow) return Option.none();

  const identity: Identity = IDENTITIES.find((known) => known === entry.identityType) ?? "other";

  const outcome: Outcome =
    verdict === null || (verdict.outcome === "refused" && slow) ? "slow" : verdict.outcome;

  return Option.some({
    outcome,
    function: functions.has(entry.identifier) ? entry.identifier : UNKNOWN_FUNCTION,
    kind: KINDS[entry.udfType],
    caller,
    identity,
    elapsedMs,
    endedAt: entry.timestamp * 1000,
    requestId: BACKEND_REQUEST_ID.test(entry.requestId) ? entry.requestId : null,
    code: verdict?.outcome === "refused" ? verdict.code : null,
    reason: verdict?.outcome === "failed" ? verdict.reason : null,
    error: verdict?.outcome === "failed" ? verdict.error : null,
    at: verdict?.at ?? null,
    retrying: entry.willRetry,
  });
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
 * Lines of each outcome together, so a flood of one never takes the room of another: a caller
 * can send malformed calls at will, which are refusals, and they never hold back a failure. A
 * media service start and an admin's ordinary use make a few dozen refusals within minutes, which
 * the refusals' share holds. All three together write at most 80 lines at once, then 16 a minute.
 */
const OUTCOME_BUDGETS: Readonly<Record<Outcome, Budget>> = {
  failed: { burst: 40, perSecond: 8 / 60 },
  refused: { burst: 30, perSecond: 6 / 60 },
  slow: { burst: 10, perSecond: 2 / 60 },
};

/** The most `Core.calls_suppressed` lines one report writes; the rest share one more line. */
export const SUPPRESSED_LINES_MAX = 10;

/** The calls of one function, outcome, and code that got no line of their own. */
export interface Suppressed {
  readonly outcome: Outcome;
  readonly function: string;
  readonly code: Code | null;
  readonly calls: number;
}

/** What one report writes: the most suppressed keys, and the calls of the rest together. */
interface SuppressedReport {
  readonly keys: ReadonlyArray<Suppressed>;
  readonly rest: { readonly functions: number; readonly calls: number };
}

/** Budgets that keep a misbehaving client or a failing function from filling the retained log. */
export interface CallBudget {
  /** Whether `line` may be written at `now`; counts it when not. */
  readonly allow: (line: CallLine, now: number) => boolean;
  /** The calls counted since the last report, the most-suppressed first, and forgets them. */
  readonly drain: () => SuppressedReport;
}

/** A fresh budget, with every bucket full. */
export const makeCallBudget = (): CallBudget => {
  const take = makeLimiter();
  const counted = new Map<string, Suppressed>();

  return {
    allow: (line, now) => {
      const key = [line.outcome, line.function, line.code ?? ""].join("\u0000");

      const routine =
        line.outcome === "refused" && line.code !== null && ROUTINE_CODES.has(line.code);

      const wait = take(
        [
          [key, routine ? ROUTINE_BUDGET : KEY_BUDGET],
          [`outcome\u0000${line.outcome}`, OUTCOME_BUDGETS[line.outcome]],
        ],
        now,
      );

      if (Option.isNone(wait)) return true;

      counted.set(key, {
        outcome: line.outcome,
        function: line.function,
        code: line.code,
        calls: (counted.get(key)?.calls ?? 0) + 1,
      });

      return false;
    },
    drain: () => {
      const all = [...counted.values()].toSorted((left, right) => right.calls - left.calls);
      const rest = all.slice(SUPPRESSED_LINES_MAX);

      counted.clear();

      return {
        keys: all.slice(0, SUPPRESSED_LINES_MAX),
        rest: { functions: rest.length, calls: rest.reduce((total, key) => total + key.calls, 0) },
      };
    },
  };
};
