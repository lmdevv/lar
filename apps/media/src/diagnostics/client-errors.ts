/**
 * `POST /api/client-errors`: a web app's unexpected error, written to the retained log at `WARN` as
 * `Client.error`, with the app that sent it named as the iOS apps' errors name theirs. The caller's
 * core session token must belong to a signed-in session.
 *
 * Three budgets keep crash loops from rotating the log's history out: one for requests from
 * anyone, checked before the core is asked who is calling; one per account; and one for every
 * account together, so many accounts at once still cannot. Every 30 s
 * `ClientErrors.suppressed` counts the reports each account, or anyone not yet known, sent over.
 */
import { ClientErrorReport, DIAGNOSTICS_ROUTES } from "@lar-media/contracts/diagnostics";
import { RateLimited } from "@lar-media/contracts/errors";
import type { UserId } from "@lar-media/contracts/ids";
import { Clock, Duration, Effect, Layer, Option, Schedule } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { bearerOf, bodyDecoder, failureResponse } from "../http/command-routes.ts";
import { makeLimiter } from "../http/rate-limit.ts";
import { redactClientErrorText } from "../observability.ts";

const ATTEMPT_BUDGET = { burst: 120, perSecond: 2 };

const ACCOUNT_BUDGET = { burst: 20, perSecond: 0.1 };

const ALL_ACCOUNTS_BUDGET = { burst: 50, perSecond: 0.2 };

const SUPPRESSED_REPORT_INTERVAL = Duration.seconds(30);

const decodeReport = bodyDecoder(ClientErrorReport, "Invalid error report");

const annotationsOf = (report: ClientErrorReport, caller: CoreCallers.Caller) => ({
  source: "client",
  userId: caller.userId,
  platform: report.platform,
  app: report.app,
  appVersion: report.appVersion,
  kind: report.kind,
  route: report.route,
  errorName: report.name,
  errorMessage: redactClientErrorText(report.message),
  stack: report.stack === undefined ? null : redactClientErrorText(report.stack),
  failedRequestId: report.requestId ?? null,
  claimedSessionId: report.sessionId ?? null,
});

/** Adds the route. */
export const layer: Layer.Layer<never, never, HttpRouter.HttpRouter | CoreCallers.Service> =
  Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const auth = yield* CoreCallers.Service;
      const take = makeLimiter();
      const suppressed = new Map<UserId | null, number>();

      const refuse = (userId: UserId | null, seconds: number) => {
        suppressed.set(userId, (suppressed.get(userId) ?? 0) + 1);

        return new RateLimited({
          message: `Too many error reports: try again in ${String(seconds)} s`,
          retryAfterSeconds: seconds,
        });
      };

      const reportSuppressed = Effect.suspend(() => {
        const counted = [...suppressed];

        suppressed.clear();

        return Effect.forEach(
          counted,
          ([userId, reports]) =>
            Effect.logWarning("ClientErrors.suppressed").pipe(
              Effect.annotateLogs({ userId, reports }),
            ),
          { discard: true },
        );
      });

      yield* Effect.forkScoped(
        Effect.repeat(Effect.delay(reportSuppressed, SUPPRESSED_REPORT_INTERVAL), Schedule.forever),
      );

      const route = Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const attempt = take([["attempts", ATTEMPT_BUDGET]], yield* Clock.currentTimeMillis);

        if (Option.isSome(attempt)) return yield* refuse(null, attempt.value);

        const caller = yield* auth.authorize(yield* bearerOf(request), "authenticated");

        const wait = take(
          [
            [`account\u0000${caller.userId}`, ACCOUNT_BUDGET],
            ["all-accounts", ALL_ACCOUNTS_BUDGET],
          ],
          yield* Clock.currentTimeMillis,
        );

        if (Option.isSome(wait)) return yield* refuse(caller.userId, wait.value);

        const report = yield* decodeReport(request);

        yield* Effect.logWarning("Client.error").pipe(
          Effect.annotateLogs(annotationsOf(report, caller)),
        );

        return HttpServerResponse.empty({ status: 204 });
      }).pipe(
        Effect.catch((error) => Effect.succeed(failureResponse(error))),
        Effect.withSpan("ClientErrors.report"),
      );

      yield* router.add("POST", DIAGNOSTICS_ROUTES.clientErrors, route);
    }),
  );
