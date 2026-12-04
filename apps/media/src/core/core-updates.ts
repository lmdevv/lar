import { Release, ReleaseOrder } from "@lar-media/contracts/release";
import type { Install } from "@lar-media/contracts/release";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { UpdateCheck } from "@lar-media/contracts/server-functions";
import { EpochMillis } from "@lar-media/contracts/units";
import {
  Clock,
  Data,
  Duration,
  Effect,
  Layer,
  Option,
  Random,
  Schedule,
  Schema,
  Stream,
} from "effect";
import { Headers, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as CoreSession from "./core-session.ts";

/** GitHub's latest Lar release: the newest one that is neither a draft nor a pre-release. */
export const LATEST_RELEASE_URL = "https://api.github.com/repos/lmdevv/lar/releases/latest";

/** What the server checks with. */
export interface Options {
  /** The release this server runs. */
  readonly release: string;
  readonly install: Install;
  /** False while `LAR_UPDATE_CHECK` is off: the server records that and never asks GitHub. */
  readonly allowed: boolean;
  /** Where GitHub names its latest release: {@link LATEST_RELEASE_URL}, or a stand-in in tests. */
  readonly url: string;
}

const ASK_TIMEOUT = Duration.seconds(10);

/** After an answer the server asks again a day later, spread over the hour after. */
const ANSWERED_AGAIN = Duration.hours(24);

const ANSWERED_SPREAD = Duration.hours(1);

/** After a rate limit the server asks at its reset, spread over five minutes, within a day. */
const LIMITED_SPREAD = Duration.minutes(5);

/** The least wait after a rate limit, should the reset GitHub names have passed on this clock. */
const LIMITED_LEAST = Duration.minutes(1);

/** After no usable answer (offline, a timeout, a server error, a redirect) the server waits this. */
const FAILED_AGAIN = Duration.hours(6);

const RECORD_BACKOFF = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("5 minutes"),
]).pipe(Schedule.jittered);

/** What one ask of GitHub learned. */
type Answer = Data.TaggedEnum<{
  /** GitHub's latest release. */
  Latest: { readonly release: Release };
  /** GitHub has no release yet: it answered 404. */
  NoRelease: {};
  /** GitHub refused for its rate limit, which resets at `resetAt`. */
  Limited: { readonly resetAt: number };
  /** No usable answer. */
  Failed: {
    readonly reason: "network" | "timeout" | "status" | "unreadable";
    readonly status: number | null;
  };
}>;

const Answer = Data.taggedEnum<Answer>();

const LatestRelease = Schema.Struct({ tag_name: Schema.String });

const decodeRelease = Schema.decodeUnknownOption(Release);

/** The release a tag names, such as `0.12.0` for `v0.12.0` or `0.12.0`; none for `latest`. */
const releaseOfTag = (tag: string): Option.Option<Release> =>
  decodeRelease(tag.startsWith("v") ? tag.slice(1) : tag);

/** When a rate limit resets: `Retry-After`, else `X-RateLimit-Reset` once none remain. */
const resetOf = (headers: Headers.Headers, now: number): number | null => {
  const retryAfter = Option.getOrNull(Headers.get(headers, "retry-after"))?.trim();

  if (retryAfter !== undefined && retryAfter !== "") {
    const seconds = Number(retryAfter);
    const at = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retryAfter);

    return Number.isNaN(at) ? null : at;
  }

  if (Option.getOrNull(Headers.get(headers, "x-ratelimit-remaining"))?.trim() !== "0") return null;

  const reset = Number(Option.getOrNull(Headers.get(headers, "x-ratelimit-reset")) ?? Number.NaN);

  return Number.isFinite(reset) ? reset * 1000 : null;
};

/** Asks GitHub once for its latest release, following no redirect; never fails. */
const ask = (client: HttpClient.HttpClient, url: string): Effect.Effect<Answer> =>
  Effect.gen(function* () {
    const response = yield* client.execute(
      HttpClientRequest.get(url).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/vnd.github+json",
          "user-agent": "Lar",
        }),
      ),
    );

    if (response.status === 200) {
      const latest = yield* HttpClientResponse.schemaBodyJson(LatestRelease)(response).pipe(
        Effect.option,
      );

      const release = Option.flatMap(latest, ({ tag_name }) => releaseOfTag(tag_name));

      return Option.isSome(release)
        ? Answer.Latest({ release: release.value })
        : Answer.Failed({ reason: "unreadable", status: 200 });
    }

    if (response.status === 404) return Answer.NoRelease();

    if (response.status === 403 || response.status === 429) {
      const resetAt = resetOf(response.headers, yield* Clock.currentTimeMillis);

      if (resetAt !== null) return Answer.Limited({ resetAt });
    }

    return Answer.Failed({ reason: "status", status: response.status });
  }).pipe(
    Effect.orElseSucceed(() => Answer.Failed({ reason: "network", status: null })),
    Effect.timeoutOrElse({
      duration: ASK_TIMEOUT,
      orElse: () => Effect.succeed(Answer.Failed({ reason: "timeout", status: null })),
    }),
  );

const at = (millis: number): EpochMillis => EpochMillis.make(Math.round(millis));

/** What the server learned and when it asks next: the part of its row an answer changes. */
interface Findings {
  readonly available: string | null;
  readonly checkedAt: EpochMillis | null;
  readonly nextAt: EpochMillis;
}

/** The row this server writes: its release, install, and setting as it runs now, and `findings`. */
const rowOf = (options: Options, findings: Findings): UpdateCheck => ({
  release: options.release,
  install: options.install,
  allowed: options.allowed,
  available: findings.available,
  checkedAt: findings.checkedAt,
  nextAt: findings.nextAt,
});

/**
 * What the server knows after `answer` at `now`, with `spread` from 0 to 1 placing the next ask in
 * its window. GitHub's latest release is available only while it is newer than `own`; a rate
 * limit or no usable answer keeps what the server learned before.
 */
const afterAnswer = (
  before: Findings,
  own: Option.Option<Release>,
  answer: Answer,
  now: number,
  spread: number,
): Findings => {
  const answered = (available: string | null): Findings => ({
    available,
    checkedAt: at(now),
    nextAt: at(
      now + Duration.toMillis(ANSWERED_AGAIN) + spread * Duration.toMillis(ANSWERED_SPREAD),
    ),
  });

  const kept = (nextAt: number): Findings => ({
    available: before.available,
    checkedAt: before.checkedAt,
    nextAt: at(nextAt),
  });

  return Answer.$match(answer, {
    Latest: ({ release }) =>
      answered(Option.isSome(own) && ReleaseOrder(release, own.value) > 0 ? release : null),
    NoRelease: () => answered(null),
    Limited: ({ resetAt }) =>
      kept(
        Math.min(
          now + Duration.toMillis(ANSWERED_AGAIN),
          Math.max(resetAt, now + Duration.toMillis(LIMITED_LEAST)) +
            spread * Duration.toMillis(LIMITED_SPREAD),
        ),
      ),
    Failed: () => kept(now + Duration.toMillis(FAILED_AGAIN)),
  });
};

/** Whether `row` was written by this server as it runs now. */
const isOwn = (options: Options, row: UpdateCheck | null): row is UpdateCheck =>
  row !== null &&
  row.release === options.release &&
  row.install === options.install &&
  row.allowed === options.allowed;

/**
 * What the server knows as it starts on `row`. On the same release it keeps what it learned and
 * when it asks next, so a restart asks nothing extra; on another release it forgets the release it
 * found, which may no longer be newer, and asks at once.
 */
const startFindings = (options: Options, row: UpdateCheck | null, now: number): Findings =>
  row !== null && row.release === options.release
    ? { available: row.available, checkedAt: row.checkedAt, nextAt: row.nextAt }
    : { available: null, checkedAt: row?.checkedAt ?? null, nextAt: at(now) };

const logAnswer = (answer: Answer, next: Findings): Effect.Effect<void> =>
  Answer.$match(answer, {
    Latest: ({ release }) =>
      Effect.logInfo("UpdateCheck.found").pipe(
        Effect.annotateLogs({ latest: release, available: next.available }),
      ),
    NoRelease: () =>
      Effect.logInfo("UpdateCheck.found").pipe(Effect.annotateLogs({ latest: null })),
    Limited: () =>
      Effect.logDebug("UpdateCheck.failed").pipe(
        Effect.annotateLogs({ reason: "rate_limited", nextAt: next.nextAt }),
      ),
    Failed: ({ reason, status }) =>
      Effect.logDebug("UpdateCheck.failed").pipe(
        Effect.annotateLogs({ reason, status, nextAt: next.nextAt }),
      ),
  });

/**
 * Asks GitHub about once a day whether a newer Lar release is out, and records what it learned in
 * the core for admins' `core.server.updates.status`. When it asks next lives in the core, so a
 * restart or a crash loop asks nothing extra. While the admins' switch is off, or `allowed` is
 * false, it records its row and asks nothing.
 */
export const layer = (
  options: Options,
): Layer.Layer<never, never, CoreSession.Service | HttpClient.HttpClient> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const session = yield* CoreSession.Service;
      const client = yield* HttpClient.HttpClient;
      const own = decodeRelease(options.release);

      // The backoff never ends, so no error passes it, and the ask is never repeated for it.
      const record = (findings: Findings) =>
        session.call(serverFunctions.recordUpdateCheck, rowOf(options, findings)).pipe(
          Effect.tapError((error) => Effect.logDebug("UpdateCheck.record_failed", error)),
          Effect.retry(RECORD_BACKOFF),
          Effect.orDie,
        );

      /** Waits until `nextAt`, asks GitHub, and records the answer. */
      const askWhenDue = (before: Findings) =>
        Effect.gen(function* () {
          const wait = before.nextAt - (yield* Clock.currentTimeMillis);

          if (wait > 0) yield* Effect.sleep(Duration.millis(wait));

          const answer = yield* ask(client, options.url);
          const now = yield* Clock.currentTimeMillis;
          const next = afterAnswer(before, own, answer, now, yield* Random.next);

          yield* logAnswer(answer, next);
          yield* record(next);
        });

      // A row this server did not write as it runs now is replaced first, which the core answers
      // with the new row. Each own row schedules one ask, and a new answer replaces the wait, so
      // the latest switch and row win; recording an answer moves `nextAt`, which schedules the next.
      yield* session.watch(serverFunctions.updateCheckState, {}).pipe(
        Stream.mapEffect(({ enabled, row }) =>
          isOwn(options, row)
            ? Effect.succeed([{ enabled, row }])
            : Effect.flatMap(Clock.currentTimeMillis, (now) =>
                record(startFindings(options, row, now)),
              ).pipe(Effect.as([])),
        ),
        Stream.flattenIterable,
        Stream.changesWith(
          (left, right) => left.enabled === right.enabled && left.row.nextAt === right.row.nextAt,
        ),
        Stream.switchMap(({ enabled, row }) =>
          enabled && options.allowed ? Stream.fromEffect(askWhenDue(row)) : Stream.empty,
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
    }),
  );
