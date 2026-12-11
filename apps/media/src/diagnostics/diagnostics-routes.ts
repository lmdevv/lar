import {
  type LogQuery,
  type LogRecord,
  MAX_EVENT_AGE_MS,
  MAX_LOG_LIMIT,
} from "@lar-media/contracts/diagnostics";
import { InvalidArgs, NotFound, RateLimited } from "@lar-media/contracts/errors";
import { PlaybackSessionId } from "@lar-media/contracts/ids";
import { EpochMillis } from "@lar-media/contracts/units";
import {
  Clock,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  References,
  Schema,
} from "effect";
import type { HttpRouter } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { commandRoute } from "../http/command-routes.ts";
import { makeLimiter } from "../http/rate-limit.ts";
import * as LogReader from "../logging/log-reader.ts";
import * as RetainedLogs from "../logging/retained-logs.ts";
import { deviceEntriesOf, ownersOf, sessionsOf, timelineOf } from "./timeline.ts";

const RECENT = Duration.days(1);

const MAX_SESSIONS = 50;

const READ_BUDGET = { burst: 10, perSecond: 0.2 };

const namesSession: LogReader.Keep = (record) =>
  Predicate.isString(record.annotations["sessionId"]);

const annotation = (
  record: LogRecord,
  key: "sessionId" | "playbackId" | "startId" | "userId" | "deviceId" | "source",
) => {
  const value = record.annotations[key];

  return Predicate.isString(value) ? value : undefined;
};

/**
 * The records of a playback, players' records of later playbacks that go on with its start, and
 * devices' records made while it or a later playback of its start was loaded.
 */
const namesStart =
  (id: string): LogReader.Keep =>
  (record) =>
    annotation(record, "sessionId") === id ||
    annotation(record, "startId") === id ||
    annotation(record, "playbackId") === id;

/** A device's own decisions (`DeviceObservation`) that `userId` reported, from `deviceId` if set. */
const reportedBy =
  (userId: string, deviceId: string | undefined): LogReader.Keep =>
  (record) =>
    annotation(record, "source") === "device" &&
    annotation(record, "userId") === userId &&
    (deviceId === undefined || annotation(record, "deviceId") === deviceId);

const decodeSessionId = Schema.decodeUnknownOption(PlaybackSessionId);

/** The start of a song playback `id`'s own records say it goes on with, else `id` itself. */
const startOf = (records: ReadonlyArray<LogRecord>, id: PlaybackSessionId): PlaybackSessionId =>
  records.flatMap((record) => Option.toArray(decodeSessionId(record.annotations["startId"])))[0] ??
  id;

/** Adds the routes. */
export const layer: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | CoreCallers.Service
  | RetainedLogs.Service
  | FileSystem.FileSystem
  | Path.Path
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const retained = yield* RetainedLogs.Service;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const take = makeLimiter();

    const allowRead = (caller: CoreCallers.Caller) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) =>
          Option.match(
            CoreCallers.isAdmin(caller) ? Option.none() : take([[caller.userId, READ_BUDGET]], now),
            {
              onNone: () => Effect.void,
              onSome: (seconds) =>
                Effect.fail(
                  new RateLimited({
                    message: `Too many diagnostics reads: try again in ${String(seconds)} s`,
                    retryAfterSeconds: seconds,
                  }),
                ),
            },
          ),
        ),
      );

    const read = (
      filter: Pick<LogQuery, "since" | "until" | "grep">,
      keep?: LogReader.Keep,
      mentions?: LogReader.Mentions,
    ) =>
      LogReader.read(
        {
          since: filter.since,
          until: filter.until,
          grep: filter.grep,
          level: "INFO",
          limit: MAX_LOG_LIMIT,
        },
        keep,
        mentions,
      ).pipe(
        Effect.scoped,
        Effect.provideService(RetainedLogs.Service, retained),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

    /**
     * The records of playback `id`, or of the whole start of a song it belongs to: a music player
     * that renews its ticket or changes stream mid-song starts another playback, and its records
     * name the start's first (`startId`). The first read finds the playback's own records, and a
     * first playback's followers; a later playback's start is read next; the followers' own server
     * lines last. A follower joins only when its records name the start's account, so a player
     * cannot add its lines to another person's song, and a playback that claims another account's
     * start reads alone. A device's decisions made while a playback of the start was loaded join
     * the same way, only from the start's account. A movie, or a song that never changed playback,
     * takes the one read. `sessionId` is the start's first playback.
     */
    const startRecords = Effect.fnUntraced(function* (id: PlaybackSessionId) {
      const own = yield* read({}, namesStart(id), [id]);

      const ownRecords = own.matches.flatMap((match) =>
        annotation(match.record, "sessionId") === id ? [match.record] : [],
      );

      const root = startOf(ownRecords, id);
      const start = root === id ? own : yield* read({}, namesStart(root), [root]);
      const records = start.matches.map((match) => match.record);
      const owners = ownersOf(records.filter((record) => annotation(record, "sessionId") === root));

      if (owners.size === 0 || [...ownersOf(ownRecords)].some((owner) => !owners.has(owner))) {
        return { sessionId: id, records: ownRecords, truncated: own.truncated };
      }

      const joined = records.filter(
        (record) =>
          annotation(record, "sessionId") === root ||
          owners.has(annotation(record, "userId") ?? ""),
      );

      const followers = [
        ...new Set(
          joined.flatMap((record) => {
            const session = annotation(record, "sessionId");

            return session === undefined || session === root ? [] : [session];
          }),
        ),
      ];

      if (followers.length === 0) {
        return { sessionId: root, records: joined, truncated: start.truncated };
      }

      const lines = yield* read(
        {},
        (record) =>
          followers.includes(annotation(record, "sessionId") ?? "") &&
          annotation(record, "startId") !== root &&
          owners.has(annotation(record, "userId") ?? ""),
        followers,
      );

      return {
        sessionId: root,
        records: [...joined, ...lines.matches.map((match) => match.record)],
        truncated: start.truncated || lines.truncated,
      };
    });

    yield* commandRoute(
      "diagnostics.playback",
      Effect.fn("DiagnosticsRoutes.playback")(function* ({ sessionId }, caller) {
        yield* allowRead(caller);
        const found = yield* startRecords(sessionId);
        const records = found.records;
        const owners = ownersOf(records);

        const allowed =
          CoreCallers.isAdmin(caller) ||
          (owners.size > 0 && [...owners].every((id) => id === caller.userId));

        const logLevel = yield* References.MinimumLogLevel;

        const timeline = allowed
          ? timelineOf(found.sessionId, records, found.truncated, logLevel)
          : Option.none();

        if (Option.isNone(timeline)) {
          return yield* new NotFound({
            message: `No playback records for session ${sessionId} in the retained logs`,
          });
        }

        return timeline.value;
      }),
    );

    // Every person reads only their own devices' decisions, an admin included.
    yield* commandRoute(
      "diagnostics.device",
      Effect.fn("DiagnosticsRoutes.device")(function* ({ deviceId, since, until }, caller) {
        yield* allowRead(caller);
        const now = yield* Clock.currentTimeMillis;
        const from = since ?? EpochMillis.make(Math.max(0, now - Duration.toMillis(RECENT)));

        if (until !== undefined && from >= until) {
          return yield* new InvalidArgs({ message: "since must be before until" });
        }

        // A batch comes after the decisions it carries, by up to the oldest event the route
        // takes, so the window applies to when each decision happened, not when its batch came.
        const found = yield* read(
          {
            since: from,
            until: until === undefined ? undefined : EpochMillis.make(until + MAX_EVENT_AGE_MS),
          },
          reportedBy(caller.userId, deviceId),
          [caller.userId],
        );

        return {
          entries: deviceEntriesOf(found.matches.map((match) => match.record)).filter(
            (entry) => entry.at >= from && (until === undefined || entry.at < until),
          ),
          truncated: found.truncated,
        };
      }),
    );

    yield* commandRoute(
      "diagnostics.sessions",
      Effect.fn("DiagnosticsRoutes.sessions")(function* ({ since }, caller) {
        yield* allowRead(caller);
        const now = yield* Clock.currentTimeMillis;

        const found = yield* read(
          {
            since: since ?? EpochMillis.make(Math.max(0, now - Duration.toMillis(RECENT))),
            grep: CoreCallers.isAdmin(caller) ? '"sessionId"' : caller.userId,
          },
          namesSession,
        );

        return sessionsOf(found.matches.map((match) => match.record))
          .filter((session) => CoreCallers.isAdmin(caller) || session.userId === caller.userId)
          .slice(0, MAX_SESSIONS);
      }),
    );
  }),
);
