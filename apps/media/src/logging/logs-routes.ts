/**
 * The retained log for owners and admins, whose core session token must hold the `admin` scope:
 *
 * - the `diagnostics.logs` media command answers the records a `LogFilter` matches as one JSON
 *   value, with whether older ones may match too and since when the log folder cannot be written
 *   or read, if it cannot;
 * - `POST /api/logs` streams them as NDJSON for a `LogQuery`. Without `follow` the answer ends
 *   after the last matching record; with it, new matching records stream until the caller
 *   disconnects, and a blank line every 15 seconds keeps idle proxies from closing the connection.
 *   A follow ends as the service begins to shut down, so an open one never holds the shutdown up.
 *   Headers say whether older records may match and since when the log folder cannot be written
 *   or read (`LOG_UNAVAILABLE_SINCE_HEADER`).
 *
 * NDJSON over a plain chunked response rather than server-sent events: it is the files' own
 * format, so the CLI passes lines through untouched, and `fetch` sends the bearer token, which a
 * browser's `EventSource` cannot.
 */
import {
  DIAGNOSTICS_ROUTES,
  LOG_TRUNCATED_HEADER,
  LOG_UNAVAILABLE_SINCE_HEADER,
  type LogFilter,
  LogQuery,
  type RetainedLog,
} from "@lar-media/contracts/diagnostics";
import { InvalidArgs } from "@lar-media/contracts/errors";
import { EpochMillis } from "@lar-media/contracts/units";
import { Duration, Effect, FileSystem, Layer, Option, Path, Stream } from "effect";
import { HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import * as CoreCallers from "../core/core-callers.ts";
import { bearerOf, bodyDecoder, commandRoute, failureResponse } from "../http/command-routes.ts";
import * as LogReader from "./log-reader.ts";
import * as RetainedLogs from "./retained-logs.ts";

const decodeQuery = bodyDecoder(LogQuery, "Invalid log query");

const KEEPALIVE = Duration.seconds(15);

/** Refuses a window that ends before or as it starts. */
const checkWindow = (filter: LogFilter): Effect.Effect<void, InvalidArgs> =>
  filter.since !== undefined && filter.until !== undefined && filter.since >= filter.until
    ? Effect.fail(new InvalidArgs({ message: "since must be before until" }))
    : Effect.void;

/** Adds the command and the NDJSON route. */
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
    const router = yield* HttpRouter.HttpRouter;
    const auth = yield* CoreCallers.Service;
    const retained = yield* RetainedLogs.Service;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const read = (query: LogQuery) =>
      LogReader.read(query).pipe(
        Effect.provideService(RetainedLogs.Service, retained),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

    yield* commandRoute(
      "diagnostics.logs",
      Effect.fn("LogsRoute.command")(function* (filter) {
        yield* checkWindow(filter);

        const found = yield* Effect.scoped(read(filter));

        const answer: RetainedLog = {
          records: found.matches.map((match) => match.record),
          truncated: found.truncated,
          unavailableSince: Option.getOrNull(
            Option.flatMap(found.unavailableSince, (at) => EpochMillis.makeOption(at)),
          ),
        };

        return answer;
      }),
    );

    const route = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;

      yield* auth.authorize(yield* bearerOf(request), "admin");

      const query = yield* decodeQuery(request);

      if (query.follow === true && query.until !== undefined) {
        return yield* new InvalidArgs({ message: "A followed log has no end: drop until" });
      }

      yield* checkWindow(query);

      const found = yield* read(query);

      const keepalive = Stream.tick(KEEPALIVE).pipe(
        Stream.drop(1),
        Stream.map(() => ""),
      );

      const lines = Stream.fromIterable(found.matches.map((match) => match.line)).pipe(
        Stream.concat(
          query.follow === true
            ? Stream.merge(found.live, keepalive).pipe(Stream.interruptWhen(retained.closing))
            : Stream.empty,
        ),
        Stream.map((line) => `${line}\n`),
        Stream.encodeText,
      );

      return HttpEffect.scopeTransferToStream(
        HttpServerResponse.stream(lines, {
          contentType: "application/x-ndjson",
          headers: {
            "cache-control": "no-store",
            [LOG_TRUNCATED_HEADER]: String(found.truncated),
            ...Option.match(found.unavailableSince, {
              onNone: () => ({}),
              onSome: (since) => ({
                [LOG_UNAVAILABLE_SINCE_HEADER]: new Date(since).toISOString(),
              }),
            }),
          },
        }),
      );
    }).pipe(
      Effect.catch((error) => Effect.succeed(failureResponse(error))),
      Effect.withSpan("LogsRoute.read"),
    );

    yield* router.add("POST", DIAGNOSTICS_ROUTES.logs, route);
  }),
);
