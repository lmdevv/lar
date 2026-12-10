/**
 * `POST /api/device-events`: a batch of a music device's own decisions, written to the retained
 * log: what it did with each Connect request (`Connect.request`, `Connect.superseded`), its tab
 * lead and offline queue (`Connect.lead`, `Connect.local_queue`), a move that got no answer
 * (`Connect.move_unanswered`), how it followed a Jam (`Jam.follow`, `Jam.corrections`), a
 * lock-screen press it ignored (`LockScreen.press_ignored`), and what it left out
 * (`Device.events_dropped`). The caller's core session token must belong to a signed-in session
 * on a device, which names the person and the device the lines carry: the batch names neither, and
 * a session on no device, as a share-link guest's or an API key's, is refused with 403. Each line
 * also carries the playback of the song the device had loaded, as the device claims it; a timeline
 * joins it only to playbacks of the same account.
 *
 * The body's size is settled before anything reads it, as for app events: a body must declare its
 * length, within `MAX_DEVICE_EVENTS_BYTES`; a chunked body is refused with 411 and a longer one
 * with 413. A batch holding any field the contract doesn't name, or any string outside its fixed
 * set, is refused whole with 400.
 *
 * A request with no token is refused with 401 before anything else. Three budgets keep a device
 * stuck in a loop from rotating the log's history out: one for requests, checked before the core
 * is asked who is calling, apart for each token the core accepted lately (`caller-budget.ts`) and
 * shared by every other; one per account; and one for every account together. The last two count
 * events. Every 30 s `DeviceEvents.suppressed` counts the events each account, or anyone not yet
 * known, sent over.
 */
import {
  DeviceObservation,
  DeviceEventsRequest,
  DIAGNOSTICS_ROUTES,
  MAX_DEVICE_EVENTS_BYTES,
  type QueuedDeviceEvent,
} from "@lar-media/contracts/diagnostics";
import { Forbidden, RateLimited } from "@lar-media/contracts/errors";
import type { PlaybackSessionId, UserId } from "@lar-media/contracts/ids";
import { Clock, Duration, Effect, Layer, Option, Schedule } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { makeCallerBudget } from "../http/caller-budget.ts";
import { bearerOf, bodyDecoder, failureResponse } from "../http/command-routes.ts";
import { makeLimiter } from "../http/rate-limit.ts";
import { LogEvent } from "./log-events.ts";

const ATTEMPT_BUDGET = { burst: 120, perSecond: 2 };

/** Each page sends at most 30 lines a minute; this leaves room for a few pages at once. */
const ACCOUNT_BUDGET = { burst: 150, perSecond: 2 };

const ALL_ACCOUNTS_BUDGET = { burst: 600, perSecond: 6 };

const SUPPRESSED_REPORT_INTERVAL = Duration.seconds(30);

const decodeRequest = bodyDecoder(DeviceEventsRequest, "Invalid device events", {
  onExcessProperty: "error",
});

const refuseBody = (status: 411 | 413, message: string) =>
  Option.some(
    HttpServerResponse.jsonUnsafe(
      { code: status === 411 ? "length_required" : "too_large", message },
      { status, headers: { "cache-control": "no-store" } },
    ),
  );

/** Why `request`'s body is refused before it is read, or none when its declared length fits. */
const bodyRefusal = (request: HttpServerRequest.HttpServerRequest) => {
  if (request.headers["transfer-encoding"] !== undefined) {
    return refuseBody(411, "Send the batch with a Content-Length");
  }

  return Number(request.headers["content-length"] ?? "0") <= MAX_DEVICE_EVENTS_BYTES
    ? Option.none()
    : refuseBody(413, "The batch is too large");
};

/** The person and device a batch comes from, as the core names its session. */
interface Reporter {
  readonly userId: UserId;
  readonly deviceId: string;
}

/** What every line carries: who sent it, from where, when, and the playback loaded then. */
interface LineFields {
  readonly source: "device";
  readonly userId: UserId;
  readonly deviceId: string;
  readonly platform: DeviceEventsRequest["platform"];
  readonly app: DeviceEventsRequest["app"];
  readonly occurredAt: string;
  playbackId?: PlaybackSessionId;
  startId?: PlaybackSessionId;
}

const commonFields = (
  request: DeviceEventsRequest,
  queued: QueuedDeviceEvent,
  reporter: Reporter,
  receivedAt: number,
): LineFields => {
  const fields: LineFields = {
    source: "device",
    userId: reporter.userId,
    deviceId: reporter.deviceId,
    platform: request.platform,
    app: request.app,
    occurredAt: new Date(receivedAt - queued.ageMs).toISOString(),
  };

  if (queued.playbackId !== undefined) fields.playbackId = queued.playbackId;

  if (queued.startId !== undefined) fields.startId = queued.startId;

  return fields;
};

/** Outcomes that mean the device could not do what a request asked, logged at `WARN`. */
const FAILED_OUTCOMES: ReadonlySet<string> = new Set(["queue-write-failed", "album-fetch-failed"]);

const logEvent = (event: DeviceObservation, fields: LineFields) =>
  DeviceObservation.match(event, {
    ConnectRequest: ({ revision, ask, outcome, lagMs, heldMs }) =>
      (FAILED_OUTCOMES.has(outcome)
        ? Effect.logWarning(LogEvent.connectRequest)
        : Effect.logInfo(LogEvent.connectRequest)
      ).pipe(Effect.annotateLogs({ ...fields, revision, ask, outcome, lagMs, heldMs })),
    ConnectSuperseded: ({ requests, revision }) =>
      Effect.logInfo(LogEvent.connectSuperseded).pipe(
        Effect.annotateLogs({ ...fields, requests, revision }),
      ),
    ConnectLead: ({ leading }) =>
      Effect.logInfo(LogEvent.connectLead).pipe(Effect.annotateLogs({ ...fields, leading })),
    ConnectLocalQueue: ({ local }) =>
      Effect.logInfo(LogEvent.connectLocalQueue).pipe(Effect.annotateLogs({ ...fields, local })),
    MoveUnanswered: ({ targetDeviceId }) =>
      Effect.logWarning(LogEvent.moveUnanswered).pipe(
        Effect.annotateLogs({ ...fields, targetDeviceId }),
      ),
    JamFollow: ({ jamId, state }) =>
      (state === "blocked"
        ? Effect.logWarning(LogEvent.jamFollow)
        : Effect.logInfo(LogEvent.jamFollow)
      ).pipe(Effect.annotateLogs({ ...fields, jamId, state })),
    JamCorrections: (summary) =>
      Effect.logInfo(LogEvent.jamCorrections).pipe(
        Effect.annotateLogs({
          ...fields,
          jamId: summary.jamId,
          windowMs: summary.windowMs,
          seeks: summary.seeks,
          nudges: summary.nudges,
          samples: summary.samples,
          medianDriftMs: summary.medianDriftMs,
          worstDriftMs: summary.worstDriftMs,
          ignoredEvents: summary.ignoredEvents,
          droppedClockSamples: summary.droppedClockSamples,
          refusedMoves: summary.refusedMoves,
        }),
      ),
    LockScreenIgnored: ({ press }) =>
      Effect.logInfo(LogEvent.lockScreenIgnored).pipe(Effect.annotateLogs({ ...fields, press })),
    EventsDropped: ({ count }) =>
      Effect.logWarning(LogEvent.deviceEventsDropped).pipe(
        Effect.annotateLogs({ ...fields, dropped: count }),
      ),
  });

/** Adds the route. */
export const layer: Layer.Layer<never, never, HttpRouter.HttpRouter | CoreCallers.Service> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const auth = yield* CoreCallers.Service;
      const take = makeLimiter();
      const callers = makeCallerBudget(ATTEMPT_BUDGET);
      const suppressed = new Map<UserId | null, number>();

      const refuse = (userId: UserId | null, events: number, seconds: number) => {
        suppressed.set(userId, (suppressed.get(userId) ?? 0) + events);

        return new RateLimited({
          message: `Too many device events: try again in ${String(seconds)} s`,
          retryAfterSeconds: seconds,
        });
      };

      const reportSuppressed = Effect.suspend(() => {
        const counted = [...suppressed];

        suppressed.clear();

        return Effect.forEach(
          counted,
          ([userId, events]) =>
            Effect.logWarning("DeviceEvents.suppressed").pipe(
              Effect.annotateLogs({ userId, events }),
            ),
          { discard: true },
        );
      });

      yield* Effect.forkScoped(
        Effect.repeat(Effect.delay(reportSuppressed, SUPPRESSED_REPORT_INTERVAL), Schedule.forever),
      );

      const route = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const bearer = yield* bearerOf(request);
        const attemptedAt = yield* Clock.currentTimeMillis;
        const attempt = callers.take(bearer, attemptedAt);

        if (Option.isSome(attempt)) return yield* refuse(null, 1, attempt.value);

        const refusal = bodyRefusal(request);

        if (Option.isSome(refusal)) return refusal.value;

        const caller = yield* callers.checked(
          bearer,
          attemptedAt,
          auth.authorize(bearer, "authenticated"),
        );

        if (caller.deviceId === null) {
          return yield* new Forbidden({
            message: "Only a session on a device reports its decisions",
          });
        }

        const reporter: Reporter = { userId: caller.userId, deviceId: caller.deviceId };
        const batch = yield* decodeRequest(request);
        const receivedAt = yield* Clock.currentTimeMillis;

        const wait = take(
          [
            [`account\u0000${caller.userId}`, ACCOUNT_BUDGET],
            ["all-accounts", ALL_ACCOUNTS_BUDGET],
          ],
          receivedAt,
          batch.events.length,
        );

        if (Option.isSome(wait)) {
          return yield* refuse(caller.userId, batch.events.length, wait.value);
        }

        yield* Effect.forEach(
          batch.events,
          (queued) => logEvent(queued.event, commonFields(batch, queued, reporter, receivedAt)),
          { discard: true },
        );

        return HttpServerResponse.empty({ status: 204 });
      }).pipe(
        Effect.catch((error) => Effect.succeed(failureResponse(error))),
        Effect.withSpan("DeviceEvents.report"),
      );

      yield* router.add("POST", DIAGNOSTICS_ROUTES.deviceEvents, route);
    }),
  );
