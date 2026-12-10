/**
 * The core's calls as its Convex backend logs them (`/api/stream_function_logs`), and which of
 * them the retained log keeps: an unexpected failure, a refusal with one of the core's codes, and a
 * call slower than `SLOW_MS`. The backend logs no arguments or results, but a failure's text can
 * quote an argument (a validator error prints the value it refused), so only the message up to
 * the first quoted value or stack frame is kept, redacted, then cut to `MESSAGE_MAX` characters.
 */
import { Option, Schema } from "effect";

import { makeLimiter } from "../http/rate-limit.ts";
import { redactText } from "../observability.ts";

/** The codes the core's `fail` refuses a call with (`packages/platform/convex/core/lib/errors.ts`). */
const RefusalCode = Schema.Literals([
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

type RefusalCode = typeof RefusalCode.Type;

/**
 * Refusals clients meet as part of the protocol, not as a problem: a session that ended
 * (`unauthenticated`, after which the client signs in again, and every subscription it held reruns
 * and is refused the same way) and a device code nobody approved yet (`pending`, which the
 * signing-in device asks about every few seconds). They get the smaller `ROUTINE_BUDGET`.
 */
const ROUTINE_CODES: ReadonlySet<RefusalCode> = new Set(["unauthenticated", "pending"]);

/** What ran a call, by the backend's name for it (`FunctionCaller` in convex-backend). */
const CALLERS: ReadonlyMap<string, string> = new Map([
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

/** Which kind of line a call gets. */
export type Outcome = "failed" | "refused" | "slow";

/** One kept call: its outcome and the line's annotations. */
export interface CallLine {
  readonly outcome: Outcome;
  readonly function: string;
  readonly kind: (typeof KINDS)[keyof typeof KINDS];
  readonly caller: string;
  readonly identity: string;
  readonly elapsedMs: number;
  /** When the backend logged the call, in milliseconds since the epoch. */
  readonly endedAt: number;
  readonly requestId: string;
  readonly code: RefusalCode | null;
  readonly error: string | null;
  /** The first stack frame outside the core's `fail`, such as `core/auth/caller.ts:138:13`. */
  readonly at: string | null;
  /** True for an attempt the backend runs again, which only a slow line reports. */
  readonly retrying: boolean;
}

/** The most characters of an error message a line keeps, after redaction. */
export const MESSAGE_MAX = 300;

const CONVEX_ERROR = /^Uncaught ConvexError: (.*)$/;

const Refusal = Schema.fromJsonString(Schema.Struct({ code: RefusalCode, message: Schema.String }));

const decodeRefusal = Schema.decodeUnknownOption(Refusal);

const STACK_FRAME = /^\s+at (?:.*\()?(?:\.\.\/)*(?:convex\/)?([^()\s]+:\d+:\d+)\)?\s*$/;

/** A line that begins a value the backend quotes from the call: a validator error's argument. */
const QUOTED_VALUE = /^(?:Value|Object|Validator):/;

const REFUSING_FRAME = "core/lib/errors.ts:";

const bounded = (text: string): string => redactText(text).slice(0, MESSAGE_MAX);

/** The message lines of `error`, up to its stack, a blank line, or a value quoted from the call. */
const messageOf = (lines: ReadonlyArray<string>): string => {
  const end = lines.findIndex(
    (line) => line.trim() === "" || STACK_FRAME.test(line) || QUOTED_VALUE.test(line),
  );

  return bounded((end === -1 ? lines : lines.slice(0, end)).join(" ").replace(/^Uncaught /, ""));
};

const frameOf = (lines: ReadonlyArray<string>): string | null =>
  lines
    .flatMap((line) => {
      const frame = STACK_FRAME.exec(line)?.[1];

      return frame === undefined || frame.startsWith(REFUSING_FRAME) ? [] : [frame];
    })
    .at(0) ?? null;

const refusalOf = (firstLine: string) =>
  Option.flatMap(Option.fromNullishOr(CONVEX_ERROR.exec(firstLine)?.[1]), decodeRefusal);

/**
 * The line `entry` gets, if any: a failure, unless it is a `ConvexError` with one of the core's
 * codes, which is a refusal; otherwise a slow line when it took at least `slowMs`. A slow refusal
 * is a slow line carrying its code. An attempt the backend retries gets only a slow line.
 */
export const classify = (entry: Completion, slowMs: number): Option.Option<CallLine> => {
  const elapsedMs = Math.round(entry.executionTime * 1000);
  const slow = elapsedMs >= slowMs;
  const lines = (entry.willRetry ? null : entry.error)?.split("\n") ?? [];
  const refusal = refusalOf(lines[0] ?? "");

  const outcome: Outcome | null =
    lines.length > 0 && Option.isNone(refusal)
      ? "failed"
      : slow
        ? "slow"
        : Option.isSome(refusal)
          ? "refused"
          : null;

  if (outcome === null) return Option.none();

  return Option.some({
    outcome,
    function: entry.identifier,
    kind: KINDS[entry.udfType],
    caller: CALLERS.get(entry.caller) ?? entry.caller,
    identity: entry.identityType,
    elapsedMs,
    endedAt: entry.timestamp * 1000,
    requestId: entry.requestId,
    code: Option.match(refusal, { onNone: () => null, onSome: ({ code }) => code }),
    error:
      lines.length === 0
        ? null
        : Option.match(refusal, {
            onNone: () => messageOf(lines),
            onSome: ({ message }) => bounded(message),
          }),
    at: frameOf(lines),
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

/** Lines of every call together: 60 at once, then 12 a minute. */
const ALL_BUDGET: Budget = { burst: 60, perSecond: 0.2 };

/** The most `Core.calls_suppressed` lines one report writes; the rest share one more line. */
export const SUPPRESSED_LINES_MAX = 10;

/** The calls of one function, outcome, and code that got no line of their own. */
export interface Suppressed {
  readonly outcome: Outcome;
  readonly function: string;
  readonly code: RefusalCode | null;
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
          ["all", ALL_BUDGET],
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
