import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { ServerReport } from "@lar-media/contracts/server-functions";
import { EpochMillis } from "@lar-media/contracts/units";
import { Clock, Duration, Effect, Layer, Option, Ref, Schedule } from "effect";

import * as BackendHealth from "../backend-health.ts";
import * as StreamSessions from "../playback/stream-sessions.ts";
import * as TranscodeCapabilities from "../playback/transcode-capabilities.ts";
import { transcodingReport } from "../playback/transcode-diagnostics.ts";
import { RELEASE } from "../release.ts";
import * as CoreSession from "./core-session.ts";

const LOOK_EVERY = Duration.seconds(15);

/** A report goes out when anything changed, and at least this often so admins see it is current. */
const HEARTBEAT = Duration.minutes(5);

const same = (left: ServerReport, right: ServerReport): boolean =>
  left.version === right.version &&
  left.activeStreams === right.activeStreams &&
  left.runsAwaitingExit === right.runsAwaitingExit &&
  left.startedAt === right.startedAt &&
  JSON.stringify(left.transcoding) === JSON.stringify(right.transcoding);

/**
 * Reports the server's version, streams, unexited runs, and what it knows about transcoding (the
 * ffmpeg build, the GPU devices, and the evidence per capability) to the core for admins'
 * `core.server.status`.
 */
export const layer: Layer.Layer<
  never,
  never,
  CoreSession.Service | StreamSessions.Service | TranscodeCapabilities.Service
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const session = yield* CoreSession.Service;
    const sessions = yield* StreamSessions.Service;
    const capabilities = yield* TranscodeCapabilities.Service;
    const startedAt = EpochMillis.make(yield* Clock.currentTimeMillis);

    const sent = yield* Ref.make<{ readonly report: ServerReport; readonly at: number } | null>(
      null,
    );

    const look = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;

      const report: ServerReport = {
        version: RELEASE,
        activeStreams: yield* sessions.activeCount,
        runsAwaitingExit: yield* sessions.runsAwaitingExit,
        startedAt,
        transcoding: transcodingReport(yield* capabilities.inventory, now),
      };

      const last = yield* Ref.get(sent);

      if (
        last !== null &&
        same(last.report, report) &&
        now - last.at < Duration.toMillis(HEARTBEAT)
      ) {
        return;
      }

      yield* session.call(serverFunctions.reportStatus, report);
      yield* Ref.set(sent, { report, at: now });
    }).pipe(Effect.catch((error) => Effect.logDebug("CoreStatus.report_failed", error)));

    yield* look.pipe(Effect.repeat(Schedule.spaced(LOOK_EVERY)), Effect.forkScoped);
  }),
);

const PROBE_EVERY = Duration.seconds(30);

const PROBE_TIMEOUT = Duration.seconds(10);

/** How soon an unanswered probe asks again, so a start or an outage turns connected promptly. */
const PROBE_RETRY = Duration.seconds(1);

/**
 * The health route's `backend`: `connected` while the core accepts the server's key and answered
 * its latest probe, `connecting` otherwise. The probe asks about a session that cannot exist, a
 * new one each time, so the core answers it itself rather than from a cached subscription.
 */
export const healthLayer: Layer.Layer<BackendHealth.Service, never, CoreSession.Service> =
  Layer.effect(
    BackendHealth.Service,
    Effect.gen(function* () {
      const session = yield* CoreSession.Service;
      const answered = yield* Ref.make(false);

      const probe = Effect.gen(function* () {
        const at = yield* Clock.currentTimeMillis;

        const answer = yield* session
          .call(serverFunctions.sessionStatus, { userId: "probe", sessionId: `probe${String(at)}` })
          .pipe(Effect.timeoutOption(PROBE_TIMEOUT), Effect.option);

        const ok = Option.isSome(Option.flatten(answer));

        yield* Ref.set(answered, ok);

        return ok;
      });

      // An answered probe waits `PROBE_EVERY`; an unanswered one, such as the first while the
      // server is still signing in, asks again after `PROBE_RETRY`.
      yield* probe.pipe(
        Effect.flatMap((ok) => Effect.sleep(ok ? PROBE_EVERY : PROBE_RETRY)),
        Effect.forever,
        Effect.forkScoped,
      );

      return BackendHealth.Service.of({
        status: Effect.gen(function* () {
          const signedIn = (yield* session.status) === "signed-in";

          return signedIn && (yield* Ref.get(answered)) ? "connected" : "connecting";
        }),
      });
    }),
  );
