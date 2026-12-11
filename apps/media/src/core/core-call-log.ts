/**
 * Follows the core's Convex function log and writes the calls worth keeping (`core-calls.ts`) to
 * the retained log: `Core.call_failed` at `ERROR`, `Core.call_refused` at `INFO`,
 * `Core.call_slow` at `WARN`, `Core.cron_runs_skipped` at `INFO` with the number of runs (`runs`)
 * of a cron the backend skipped when it was not running, and a signed-out caller's call of any
 * outcome as `Core.signed_out_call`, below `ERROR` (`isSignedOut` in `core-calls.ts` states the
 * rule). Each
 * names the function, its kind, what called it, its time, and a code or reason from a closed set;
 * no line holds words a caller chose, beyond text read from the error of a call that is not signed
 * out (`core-calls.ts` says how). A line names a function only when the core has it: the follower
 * lists the core's functions and HTTP routes with the backend's `_system/cli/modules:apiSpec` the
 * first time a call names one, and again at most once a minute while calls name one the list
 * lacks, since a deploy adds functions; any other name is written `unknown`.
 *
 * The backend keeps its latest 1,000 calls in memory and answers `GET /api/stream_function_logs`
 * with the entries logged after a cursor, the time it logged the last one, waiting up to 60 s for
 * a first one. The follower asks with the core's admin key, starting the first time after the
 * newest call the backend holds, and asks again at once after a page that held entries, so it
 * keeps up with the log as fast as the backend hands it over; it waits a second only after an
 * empty page. A call an action made waits for the call that began its chain, which the backend
 * logs after it (`settle`). Before it writes a page's lines it saves the page's cursor, with the
 * lines still waiting, in `DATA_DIR/core-calls.cursor`, so a service that restarts resumes after
 * the last call it wrote, still waiting on the same calls, and never writes one twice; a crash
 * between the two loses that page's lines instead. Each line carries `endedAt`, when the backend
 * logged the call, since calls made while the service was down are written when it reads them.
 *
 * An entry holds what its caller sent when the backend quotes it, such as arguments it refused, so
 * a stranger's calls can make a page of gigabytes. The follower reads each page as it streams in
 * and keeps only the fields it reads, with long strings cut (`function-log-page.ts`), so the
 * memory it holds stays the same however large the page, and every entry still gets its line.
 *
 * A page that holds the whole buffer may have lost calls the follower never read, a cursor file it
 * cannot read leaves it starting after the newest call, as a first start does, and so does a
 * cursor ahead of the clock and of every call the backend holds, which the backend would log no
 * call after until its clock passed it; the follower finds one at the first empty page, within the
 * backend's 60 s wait. `Core.calls_missed` says so, naming the span the lost calls fell in (`reason`, `since`, `until`)
 * since the log does not number its entries. The first is written at once and the rest at most
 * once a minute, each counting the spans it covers (`spans`) and their total length (`gapMs`). A
 * backend that restarted forgets every call, so calls it made after the last read and before it
 * stopped are lost without a line.
 *
 * Budgets hold back repeats and give failures, refusals, slow calls, and signed-out calls each
 * their own share (`makeCallBudget`); every minute `Core.calls_suppressed` counts what they held
 * back of the first three, by function or by outcome, and `Core.signed_out_calls_suppressed` the
 * last, by outcome, each line at the level of the one outcome it counts. A log or function list
 * the follower cannot read, because the backend is down, refuses the key, or has no such route,
 * logs `Core.log_unreadable` once, naming which (`source`), and is asked again with backoff, up to
 * a minute apart, and `Core.log_resumed` once both answer, so it can come that long after the
 * backend answers again. A refused key stays refused until the service restarts with the right
 * one, since it reads its settings once, and the restarted service writes no `Core.log_resumed`,
 * since it never found the log unreadable. A hard kill loses the counts held since the last
 * minute's report, which a stop writes.
 *
 * Nothing stops the follower without a line. A loop that ends, for any reason, or that finishes no
 * read of the backend for `STALL_LIMIT`, logs `Core.log_stalled` with its `reason` (`stopped` or
 * `no_read`), and starts again a minute later from the cursor it holds, so at most one such line
 * comes a minute; the log counts as unreadable until a read succeeds, which writes
 * `Core.log_resumed`.
 */
import {
  Clock,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
  Ref,
  Schedule,
  Schema,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientResponse } from "effect/http";

import { SLOW_MS } from "../diagnostics/log-events.ts";
import * as MediaConfig from "../media-config.ts";
import { isNotFound } from "../platform/file-info.ts";
import {
  type CallLine,
  Completion,
  type FunctionNames,
  levelOf,
  makeCallBudget,
  makeMissedBudget,
  type Missed,
  type Settled,
  settle,
  type Suppressed,
  type SuppressedGroup,
  UNKNOWN_FUNCTION,
  Waiting,
} from "./core-calls.ts";
import { readPage } from "./function-log-page.ts";

/** The follower's log messages. */
const CoreCallEvent = {
  failed: "Core.call_failed",
  refused: "Core.call_refused",
  slow: "Core.call_slow",
  skipped: "Core.cron_runs_skipped",
  signedOut: "Core.signed_out_call",
  suppressed: "Core.calls_suppressed",
  signedOutSuppressed: "Core.signed_out_calls_suppressed",
  missed: "Core.calls_missed",
  unreadable: "Core.log_unreadable",
  resumed: "Core.log_resumed",
  stalled: "Core.log_stalled",
  off: "Core.log_off",
  cursorUnsaved: "Core.cursor_unsaved",
} as const;

const LOG_ROUTE = "/api/stream_function_logs";

/** The calls the backend keeps (its `MAX_UDF_EXECUTION`); a page this full may have lost some. */
const BUFFER_CALLS = 1000;

/**
 * The backend answers an idle request after 60 s, and sends a page it built at the network's
 * speed, which the follower reads at gigabytes a second, far past any page the backend can hold.
 */
const REQUEST_TIMEOUT = Duration.seconds(75);

/**
 * How long the loop may go without finishing a read before it is started again. The longest gap a
 * working loop leaves is one backoff wait, at most 72 s with jitter, then one read, at most
 * `REQUEST_TIMEOUT`, so 3 minutes passes only when a read or a write never ends.
 */
const STALL_LIMIT = Duration.minutes(3);

/** How long the follower waits after it says its loops stalled before it starts them again. */
const RESTART_GAP = Duration.minutes(1);

/** How long stalled loops get to stop before the next ones start anyway. */
const STOP_WAIT = Duration.seconds(10);

/** How long the follower waits after an empty page before it asks again. */
const POLL_GAP = Duration.seconds(1);

/** A cursor no page moved past since this long is saved anyway, for `Core.calls_missed`. */
const CURSOR_SAVE_EVERY = Duration.minutes(1);

/**
 * How far a cursor may run ahead of the follower's clock before an empty page after it means the
 * backend logs no call after it. The backend stamps each call with its own clock, never earlier
 * than the call before, and runs on the follower's host, so a cursor it gave is behind the clock
 * by the time the follower reads it; the margin covers a clock that is slewed or a few seconds off.
 */
const AHEAD_MARGIN = Duration.seconds(10);

const SUPPRESSED_REPORT_INTERVAL = Duration.minutes(1);

const CURSOR_FILE = "core-calls.cursor";

/**
 * A function the list lacks is looked up again at most this often: a deploy adds functions, and a
 * caller can name any it likes.
 */
const NAMES_STALE_AFTER = Duration.minutes(1);

/** The backend's system query that lists every function and HTTP route, as `convex function-spec` asks. */
const FUNCTION_LIST_CALL = { path: "_system/cli/modules:apiSpec", args: {}, format: "json" };

const backoff = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("60 seconds"),
]).pipe(Schedule.jittered);

const Page = Schema.Struct({ newCursor: Schema.Finite, entries: Schema.Array(Schema.Unknown) });

const FunctionList = Schema.Struct({
  status: Schema.Literal("success"),
  value: Schema.Array(
    Schema.Union([
      Schema.Struct({
        functionType: Schema.Literals(["Query", "Mutation", "Action"]),
        identifier: Schema.String,
      }),
      Schema.Struct({
        functionType: Schema.Literal("HttpAction"),
        method: Schema.String,
        path: Schema.String,
      }),
    ]),
  ),
});

/**
 * The names the function log gives the listed functions: the list names a module by its bundled
 * file (`core/accounts/users.js:create`), the log without its extension.
 */
const namesOf = ({ value }: typeof FunctionList.Type): FunctionNames =>
  new Set(
    value.map((listed) =>
      listed.functionType === "HttpAction"
        ? `${listed.method} ${listed.path}`
        : listed.identifier.replace(/\.js:/u, ":"),
    ),
  );

const decodeCompletion = Schema.decodeUnknownOption(Completion);

const isCompletion = Schema.is(Schema.Struct({ kind: Schema.Literal("Completion") }));

/** The saved place in the log, and the lines that waited there. */
const SavedCursor = Schema.fromJsonString(
  Schema.Struct({ cursor: Schema.Finite, waiting: Schema.Array(Waiting) }),
);

const decodeSaved = Schema.decodeUnknownOption(SavedCursor);

/**
 * Where the follower starts: the place it saved, if any, and whether it found a cursor file it
 * could not read, as garbled, of another shape, or empty.
 */
interface Place {
  readonly saved: Option.Option<typeof SavedCursor.Type>;
  readonly unreadable: boolean;
}

const UNREADABLE: Place = { saved: Option.none(), unreadable: true };

const encodeSaved = Schema.encodeSync(SavedCursor);

class FunctionLogUnreadable extends Schema.TaggedError<
  FunctionLogUnreadable,
  { readonly brand: unique symbol }
>()("FunctionLogUnreadable", {
  /** Which read failed: the function log itself, or the list of the core's functions. */
  source: Schema.Literals(["log", "function_list"]),
  reason: Schema.Literals(["refused", "missing", "status", "unreachable", "timeout", "malformed"]),
  status: Schema.NullOr(Schema.Int),
}) {
  override get message(): string {
    return `Core ${this.source === "log" ? "function log" : "function list"} unreadable: ${this.reason}${this.status === null ? "" : ` (HTTP ${String(this.status)})`}`;
  }
}

const statusReason = (status: number): FunctionLogUnreadable["reason"] =>
  status === 401 || status === 403 ? "refused" : status === 404 ? "missing" : "status";

/** Where the core's backend is, its admin key, where the cursor lives, and the slow threshold. */
export interface Options {
  readonly convexUrl: string;
  readonly adminKey: Redacted.Redacted;
  readonly cursorFile: string;
  readonly slowMs: number;
}

const iso = (millis: number): string => new Date(millis).toISOString();

/** A line's annotations; `runs` only on a line of skipped cron runs, the one line that has it. */
const lineAnnotations = (line: CallLine) => {
  const annotations = {
    function: line.function,
    kind: line.kind,
    caller: line.caller,
    identity: line.identity,
    elapsedMs: line.elapsedMs,
    endedAt: iso(line.endedAt),
    requestId: line.requestId,
    code: line.code,
    reason: line.reason,
    error: line.error,
    at: line.at,
    retrying: line.retrying,
  };

  return line.runs === null ? annotations : { ...annotations, runs: line.runs };
};

const writeMissed = ({ reason, since, until, spans, gapMs }: Missed) =>
  Effect.logWarning(CoreCallEvent.missed).pipe(
    Effect.annotateLogs({
      reason,
      since: since === null ? null : iso(since),
      until: iso(until),
      spans,
      gapMs: gapMs === null ? null : Math.round(gapMs),
    }),
  );

const writeLine = (line: CallLine) =>
  line.signedOut
    ? Effect.logWithLevel(levelOf(line))(CoreCallEvent.signedOut).pipe(
        Effect.annotateLogs({ outcome: line.outcome, ...lineAnnotations(line) }),
      )
    : Effect.logWithLevel(levelOf(line))(CoreCallEvent[line.outcome]).pipe(
        Effect.annotateLogs(lineAnnotations(line)),
      );

const writeSuppressed = ({ outcome, function: fn, code, calls }: Suppressed) =>
  Effect.logWithLevel(levelOf({ outcome, signedOut: false }))(CoreCallEvent.suppressed).pipe(
    Effect.annotateLogs({ outcome, function: fn, code, calls }),
  );

/** One line for calls of one outcome counted together, at that outcome's level. */
const writeGroup = (
  event: string,
  signedOut: boolean,
  { outcome, functions, calls }: SuppressedGroup,
) =>
  Effect.logWithLevel(levelOf({ outcome, signedOut }))(event).pipe(
    Effect.annotateLogs({ outcome, functions, calls }),
  );

const named = ({ lines, waiting }: Settled): ReadonlyArray<CallLine> => [
  ...lines,
  ...waiting.map(({ line }) => line),
];

/** Follows the log for as long as the scope lasts; never fails. */
export const make = Effect.fn("CoreCallLog.make")(function* (options: Options) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const client = (yield* HttpClient.HttpClient).pipe(
    // An idle install asks every few seconds; a span per ask would bury every other trace.
    HttpClient.transform((effect) =>
      Effect.provideService(effect, HttpClient.TracerDisabledWhen, () => true),
    ),
  );

  const budget = makeCallBudget();
  const unreadableSince = yield* Ref.make(Option.none<number>());

  const known = yield* Ref.make<{ readonly names: FunctionNames; readonly loadedAt: number }>({
    names: new Set(),
    loadedAt: Number.NEGATIVE_INFINITY,
  });

  const unsaved = yield* Ref.make(false);

  const loadPlace: Effect.Effect<Place> = fs.readFileString(options.cursorFile).pipe(
    Effect.map((text): Place => {
      const saved = decodeSaved(text);

      return { saved, unreadable: Option.isNone(saved) };
    }),
    Effect.catchIf(isNotFound, () =>
      Effect.succeed<Place>({ saved: Option.none(), unreadable: false }),
    ),
    Effect.orElseSucceed(() => UNREADABLE),
  );

  const place = yield* loadPlace;
  const placeUnreadable = yield* Ref.make(place.unreadable);

  const position = yield* Ref.make({
    cursor: Option.map(place.saved, ({ cursor }) => cursor),
    waiting: Option.match(place.saved, {
      onNone: (): ReadonlyArray<Waiting> => [],
      onSome: ({ waiting }) => waiting,
    }),
    savedAt: 0,
  });

  const missedBudget = makeMissedBudget();

  const noteMissed = (missed: Missed, now: number) =>
    Option.match(missedBudget.note(missed, now), {
      onNone: () => Effect.void,
      onSome: writeMissed,
    });

  const reportMissed = Effect.flatMap(Clock.currentTimeMillis, (now) =>
    Option.match(missedBudget.drain(now), { onNone: () => Effect.void, onSome: writeMissed }),
  );

  yield* fs
    .makeDirectory(path.dirname(options.cursorFile), { recursive: true })
    .pipe(Effect.ignore);

  const saveCursor = Effect.fnUntraced(function* (
    cursor: number,
    waiting: ReadonlyArray<Waiting>,
    now: number,
  ) {
    const part = `${options.cursorFile}.part`;

    yield* fs.writeFileString(part, encodeSaved({ cursor, waiting })).pipe(
      Effect.andThen(fs.rename(part, options.cursorFile)),
      Effect.matchEffect({
        onFailure: (error) =>
          Effect.flatMap(Ref.getAndSet(unsaved, true), (already) =>
            already ? Effect.void : Effect.logWarning(CoreCallEvent.cursorUnsaved, error),
          ),
        onSuccess: () => Ref.set(unsaved, false),
      }),
    );
    yield* Ref.set(position, { cursor: Option.some(cursor), waiting, savedAt: now });
  });

  /** When a read of the backend last ended, either way, which the watchdog measures from. */
  const lastRead = yield* Ref.make(yield* Clock.currentTimeMillis);

  const readEnded = Effect.flatMap(Clock.currentTimeMillis, (now) => Ref.set(lastRead, now));

  /**
   * The backend's 200 answer to `request`, asked with the admin key; failing names `source` as
   * what could not be read.
   */
  const send = (
    request: HttpClientRequest.HttpClientRequest,
    source: FunctionLogUnreadable["source"],
  ): Effect.Effect<HttpClientResponse.HttpClientResponse, FunctionLogUnreadable> =>
    client
      .execute(
        HttpClientRequest.setHeader(
          request,
          "authorization",
          `Convex ${Redacted.value(options.adminKey)}`,
        ),
      )
      .pipe(
        Effect.mapError(
          () => new FunctionLogUnreadable({ source, reason: "unreachable", status: null }),
        ),
        Effect.filterOrElse(
          (response) => response.status === 200,
          (response) =>
            Effect.fail(
              new FunctionLogUnreadable({
                source,
                reason: statusReason(response.status),
                status: response.status,
              }),
            ),
        ),
      );

  /** `body`, as `schema` reads it, within `REQUEST_TIMEOUT`, noting when the read ended. */
  const decoded = <I, A>(
    body: Effect.Effect<I, FunctionLogUnreadable>,
    schema: Schema.Decoder<A>,
    source: FunctionLogUnreadable["source"],
  ) =>
    body.pipe(
      Effect.flatMap((json) =>
        Effect.mapError(
          Schema.decodeEffect(schema)(json),
          () => new FunctionLogUnreadable({ source, reason: "malformed", status: 200 }),
        ),
      ),
      Effect.timeoutOrElse({
        duration: REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(new FunctionLogUnreadable({ source, reason: "timeout", status: null })),
      }),
      Effect.ensuring(readEnded),
    );

  /**
   * The page after `cursor`, read as it streams in (`readPage`): a body that breaks off is
   * `unreachable`, and one that is not a page `malformed`.
   */
  const read = (cursor: number) =>
    decoded(
      send(
        HttpClientRequest.get(`${options.convexUrl}${LOG_ROUTE}`).pipe(
          HttpClientRequest.setUrlParam("cursor", String(cursor)),
        ),
        "log",
      ).pipe(
        Effect.flatMap((response) => readPage(response.stream)),
        Effect.catchTags({
          PageMalformed: () =>
            Effect.fail(
              new FunctionLogUnreadable({ source: "log", reason: "malformed", status: 200 }),
            ),
          HttpClientError: () =>
            Effect.fail(
              new FunctionLogUnreadable({ source: "log", reason: "unreachable", status: 200 }),
            ),
        }),
      ),
      Page,
      "log",
    );

  const loadNames = (now: number) =>
    decoded(
      send(
        HttpClientRequest.post(`${options.convexUrl}/api/query`).pipe(
          HttpClientRequest.bodyJsonUnsafe(FUNCTION_LIST_CALL),
        ),
        "function_list",
      ).pipe(
        Effect.flatMap((response) =>
          Effect.mapError(
            response.json,
            () =>
              new FunctionLogUnreadable({
                source: "function_list",
                reason: "malformed",
                status: 200,
              }),
          ),
        ),
      ),
      FunctionList,
      "function_list",
    ).pipe(
      Effect.map(namesOf),
      Effect.tap((names) => Ref.set(known, { names, loadedAt: now })),
    );

  /**
   * What `completions` settle after `waiting`, naming each function the core has, looked up again
   * when stale.
   */
  const linesOf = (
    waiting: ReadonlyArray<Waiting>,
    completions: ReadonlyArray<Completion>,
    now: number,
  ) =>
    Effect.gen(function* () {
      const held = yield* Ref.get(known);
      const settled = settle(waiting, completions, options.slowMs, held.names, now);

      return named(settled).some((line) => line.function === UNKNOWN_FUNCTION) &&
        now - held.loadedAt >= Duration.toMillis(NAMES_STALE_AFTER)
        ? settle(waiting, completions, options.slowMs, yield* loadNames(now), now)
        : settled;
    });

  /** Says the log reads again, once, after it was unreadable. */
  const resumed = (now: number) =>
    Effect.flatMap(Ref.getAndSet(unreadableSince, Option.none()), (since) =>
      Option.isSome(since)
        ? Effect.logInfo(CoreCallEvent.resumed).pipe(
            Effect.annotateLogs({ unreadableMs: now - since.value }),
          )
        : Effect.void,
    );

  /**
   * Whether the newest call the backend holds is behind `cursor`, in which case the follower now
   * begins after it, and says calls before it may be missing when there are any.
   */
  const aheadOfNewest = Effect.fnUntraced(function* (
    cursor: number,
    waiting: ReadonlyArray<Waiting>,
    now: number,
  ) {
    const newest = yield* read(0);

    if (newest.newCursor >= cursor) return false;

    yield* saveCursor(newest.newCursor, waiting, now);

    if (newest.entries.length > 0) {
      yield* noteMissed(
        { reason: "cursor_ahead", since: null, until: newest.newCursor, spans: 1, gapMs: null },
        now,
      );
    }

    return true;
  });

  const step = Effect.gen(function* () {
    const { cursor: from, waiting } = yield* Ref.get(position);
    const page = yield* read(Option.getOrElse(from, () => 0));
    const now = yield* Clock.currentTimeMillis;

    // A first start begins after the newest call the backend holds, so no line carries the time
    // it was read instead of the time of a call that may be hours old. One after a cursor file it
    // could not read says that calls made before then may be missing.
    if (Option.isNone(from)) {
      yield* resumed(now);
      yield* saveCursor(page.newCursor, [], now);

      if (yield* Ref.getAndSet(placeUnreadable, false)) {
        yield* noteMissed(
          {
            reason: "cursor_unreadable",
            since: null,
            until: page.newCursor,
            spans: 1,
            gapMs: null,
          },
          now,
        );
      }

      return true;
    }

    // The backend answers a cursor ahead of every call it holds only with calls stamped after it,
    // which a backend stamping by a clock behind the cursor never makes: a hand-set cursor file,
    // or a backend that restarted after its clock stepped back. When the newest call is behind it,
    // the follower begins after that call, as a first start does, and says calls may be missing.
    // One whose cursors run ahead of the clock as far, as they do after a step back while it ran,
    // still logs calls after the cursor, and the follower keeps its place.
    if (
      page.entries.length === 0 &&
      from.value - now > Duration.toMillis(AHEAD_MARGIN) &&
      (yield* aheadOfNewest(from.value, waiting, now))
    ) {
      return true;
    }

    const completions = page.entries.flatMap((entry) => Option.toArray(decodeCompletion(entry)));
    const { lines, waiting: stillWaiting } = yield* linesOf(waiting, completions, now);
    const first = completions.at(0);

    yield* resumed(now);

    const missed: Option.Option<Missed> =
      first !== undefined && page.entries.filter(isCompletion).length >= BUFFER_CALLS
        ? Option.some({
            reason: "buffer_full",
            since: from.value,
            until: first.timestamp * 1000,
            spans: 1,
            gapMs: first.timestamp * 1000 - from.value,
          })
        : Option.none();

    const { savedAt } = yield* Ref.get(position);

    // The cursor is saved before the lines are written, and the two are not interrupted apart. A
    // page left unsaved leaves the file before it, so a restart reads its calls again.
    yield* Effect.uninterruptible(
      Effect.gen(function* () {
        if (
          lines.length > 0 ||
          Option.isSome(missed) ||
          now - savedAt >= Duration.toMillis(CURSOR_SAVE_EVERY)
        ) {
          yield* saveCursor(page.newCursor, stillWaiting, now);
        } else {
          yield* Ref.update(position, (held) => ({
            ...held,
            cursor: Option.some(page.newCursor),
            waiting: stillWaiting,
          }));
        }

        if (Option.isSome(missed)) yield* noteMissed(missed.value, now);

        yield* Effect.forEach(
          lines.filter((line) => budget.allow(line, now)),
          writeLine,
          { discard: true },
        );
      }),
    );

    return page.entries.length > 0;
  });

  const unreadable = (error: FunctionLogUnreadable) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const held = yield* Ref.getAndUpdate(unreadableSince, (since) =>
        Option.orElse(since, () => Option.some(now)),
      );

      if (Option.isNone(held)) {
        yield* Effect.logWarning(CoreCallEvent.unreadable).pipe(
          Effect.annotateLogs({ source: error.source, reason: error.reason, status: error.status }),
        );
      }
    });

  const reportSuppressed = Effect.suspend(() => {
    const { keys, rest, signedOut } = budget.drain();

    return Effect.forEach(keys, writeSuppressed, { discard: true }).pipe(
      Effect.andThen(
        Effect.forEach(rest, (group) => writeGroup(CoreCallEvent.suppressed, false, group), {
          discard: true,
        }),
      ),
      Effect.andThen(reportMissed),
      Effect.andThen(
        Effect.forEach(
          signedOut,
          (group) => writeGroup(CoreCallEvent.signedOutSuppressed, true, group),
          { discard: true },
        ),
      ),
    );
  });

  // Runs after the fibers below stop: the last page's cursor and counts are kept.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const { cursor, waiting } = yield* Ref.get(position);

      if (Option.isSome(cursor)) {
        yield* saveCursor(cursor.value, waiting, yield* Clock.currentTimeMillis);
      }

      yield* reportSuppressed;
    }),
  );

  const follow = step.pipe(
    Effect.tapError(unreadable),
    Effect.retry(backoff),
    Effect.flatMap((more) => (more ? Effect.void : Effect.sleep(POLL_GAP))),
    Effect.forever,
  );

  const report = Effect.repeat(
    Effect.delay(reportSuppressed, SUPPRESSED_REPORT_INTERVAL),
    Schedule.forever,
  );

  /** Waits until no read has ended for `STALL_LIMIT`. */
  const stalled = Effect.gen(function* () {
    for (;;) {
      const left =
        Duration.toMillis(STALL_LIMIT) -
        ((yield* Clock.currentTimeMillis) - (yield* Ref.get(lastRead)));

      if (left <= 0) return;

      yield* Effect.sleep(Duration.millis(left));
    }
  });

  /**
   * Runs the loops for as long as the scope lasts. When they stop, which only a defect does, or
   * finish no read for `STALL_LIMIT`, it says so, counts the log unreadable until a read succeeds,
   * and starts them again from the cursor `position` holds after `RESTART_GAP`, giving stalled
   * loops `STOP_WAIT` of it to stop.
   */
  const supervised = Effect.gen(function* () {
    yield* readEnded;

    const loops = yield* Effect.forkChild(
      Effect.all([follow, report], { concurrency: "unbounded", discard: true }),
    );

    const reason = yield* Effect.race(
      Effect.as(Fiber.await(loops), "stopped" as const),
      Effect.as(stalled, "no_read" as const),
    );

    const now = yield* Clock.currentTimeMillis;

    yield* Effect.logWarning(CoreCallEvent.stalled).pipe(
      Effect.annotateLogs({ reason, sinceReadMs: now - (yield* Ref.get(lastRead)) }),
    );
    yield* Ref.update(unreadableSince, (since) => Option.orElse(since, () => Option.some(now)));

    if (reason === "no_read") yield* Effect.timeoutOption(Fiber.interrupt(loops), STOP_WAIT);

    yield* Effect.sleep(RESTART_GAP);
  });

  yield* Effect.forkScoped(Effect.forever(supervised));
});

/**
 * Follows the core's log at `CONVEX_URL` with `CONVEX_SELF_HOSTED_ADMIN_KEY`, the key backups use;
 * without either it logs `Core.log_off` once, naming the missing setting, and follows nothing.
 */
export const layer: Layer.Layer<
  never,
  never,
  MediaConfig.Service | HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* MediaConfig.Service;
    const path = yield* Path.Path;

    if (Option.isNone(config.convexUrl) || Option.isNone(config.convexAdminKey)) {
      yield* Effect.logInfo(CoreCallEvent.off).pipe(
        Effect.annotateLogs({
          missing: Option.isNone(config.convexUrl) ? "CONVEX_URL" : "CONVEX_SELF_HOSTED_ADMIN_KEY",
        }),
      );

      return;
    }

    yield* make({
      convexUrl: config.convexUrl.value,
      adminKey: config.convexAdminKey.value,
      cursorFile: path.join(config.dataDir, CURSOR_FILE),
      slowMs: SLOW_MS,
    });
  }),
);
