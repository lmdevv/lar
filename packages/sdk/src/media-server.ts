import type {
  MediaCommandArgs,
  MediaCommandName,
  MediaCommandResult,
} from "@lar-media/contracts/media-commands";
import {
  AppEventsRequest,
  ClientDiagnosticsRequest,
  ClientErrorReport,
  DIAGNOSTICS_ROUTES,
  DeviceEventsRequest,
} from "@lar-media/contracts/diagnostics";
import { Clock, Effect, Option, Redacted, Schema } from "effect";

import { reportGate, reportOf } from "./client-error-report";
import type { ErrorContext } from "./client-error-report";
import { baseUrl, encodeJson, requestJson } from "./media-http";

/** The session a media server call goes out as: `createPlatform`'s `session` is one. */
export interface MediaServerSession {
  /** Calls `use` under the session's refusal rule, using the in-memory token if requested. */
  readonly refreshOnRefusal: <A>(
    use: (token: string | null) => Promise<A>,
    useHeldToken?: boolean,
  ) => Promise<A>;
}

/** Where the media server answers and the session its calls go out as. */
export type MediaServerOptions = {
  /** The media server's base URL, such as `https://media.example.com`. */
  readonly url: string;
} & (
  | {
      /**
       * The signed-in session, whose token goes as the bearer. A refusal follows the rule every
       * platform call does: one refresh while the session is still the one the call went out
       * with, and never a second send.
       */
      readonly session: MediaServerSession;
    }
  | {
      /** The signed-in session's auth token; null while signed out. A refusal refreshes nothing. */
      readonly accessToken: () => Promise<string | null>;
    }
);

/** The media server's own routes, called as the signed-in person of the core (ADR 0010). */
export interface MediaServer {
  /**
   * Runs a media server command with the session's token as the bearer. Rejects with the
   * command's tagged errors, `TransportError`, or `ProtocolError`.
   */
  readonly run: <Name extends MediaCommandName>(
    name: Name,
    args: MediaCommandArgs<Name>,
  ) => Promise<MediaCommandResult<Name>>;
  /**
   * Writes an app's unexpected error to the media server's retained log as the signed-in person;
   * sends nothing while signed out.
   */
  readonly reportError: (report: ClientErrorReport) => Promise<void>;
  /**
   * Writes an unexpected error, caught as `context` says, to the retained log as `reportError`
   * does, but at most once per repeat window for the same error and never during a pause the
   * server asked for (`ClientErrors`). Never rejects: a report that cannot go out is dropped.
   */
  readonly reportCaught: (cause: unknown, context: ErrorContext) => Promise<void>;
  /**
   * Sends a batch of a player's diagnostic events as the signed-in person, with the playback's
   * ticket in the body naming the playback they belong to; sends nothing while signed out.
   */
  readonly reportClientEvents: (request: ClientDiagnosticsRequest) => Promise<void>;
  /**
   * Sends a batch of an app's own events (launches, screen opens, errors) as the signed-in
   * person. Answers `signed-out`, sending nothing, while signed out. Rejects with `RateLimited`
   * when the server refuses the batch for its budget, `TransportError`, or `ProtocolError`.
   */
  readonly reportAppEvents: (request: AppEventsRequest) => Promise<"sent" | "signed-out">;
  /**
   * Sends a batch of a music device's own decisions (Connect requests, Jam following) as the
   * signed-in person, whose session names the device. Answers `signed-out`, sending nothing, while
   * signed out. Rejects with `RateLimited` when the server refuses the batch for its budget,
   * `TransportError`, or `ProtocolError`.
   */
  readonly reportDeviceEvents: (request: DeviceEventsRequest) => Promise<"sent" | "signed-out">;
}

const bearerOf = (token: string | null): Option.Option<Redacted.Redacted> =>
  Option.map(Option.fromNullishOr(token), Redacted.make);

/**
 * Runs `use` with the session's token as the bearer, none while signed out, under the session's
 * refusal rule when the options name one. Rejects as `use` fails.
 */
export const withBearer = <A, E>(
  options: MediaServerOptions,
  use: (bearer: Option.Option<Redacted.Redacted>) => Effect.Effect<A, E>,
  useHeldToken = false,
): Promise<A> => {
  const attempt = (token: string | null): Promise<A> => Effect.runPromise(use(bearerOf(token)));

  return "session" in options
    ? options.session.refreshOnRefusal(attempt, useHeldToken)
    : options.accessToken().then(attempt);
};

/** Posts `body` to `path` as the bearer; with none, sends nothing. Answers whether it sent. */
const postSignedIn =
  (
    options: MediaServerOptions,
    operation: string,
    path: string,
    body: Effect.Effect<Schema.Json>,
    keepalive = false,
  ) =>
  (bearer: Option.Option<Redacted.Redacted>) =>
    Effect.gen(function* () {
      if (Option.isNone(bearer)) return "signed-out" as const;

      yield* requestJson(
        {
          operation,
          url: `${baseUrl(options.url)}${path}`,
          method: "POST",
          body: Option.some(yield* body),
          bearer,
          keepalive,
        },
        Schema.Null,
      );

      return "sent" as const;
    });

/** The media server's routes at `options.url`, called as the session the options name. */
export const createMediaServer = (options: MediaServerOptions): MediaServer => {
  const gate = reportGate();

  // A bounded web report fits in a keepalive request and can finish after the page leaves.
  const sendReport = (report: ClientErrorReport) =>
    postSignedIn(
      options,
      "reportError",
      DIAGNOSTICS_ROUTES.clientErrors,
      encodeJson(ClientErrorReport, report),
      report.platform === "web",
    );

  return {
    // The command list loads with the first command, so a client that only reports errors, such
    // as every page of the movies client, does not carry it.
    run: (name, args) =>
      import("./media-commands").then(({ runMediaCommand }) =>
        runMediaCommand(options, name, args),
      ),
    reportError: (report) =>
      withBearer(
        options,
        (bearer) => Effect.asVoid(sendReport(report)(bearer)),
        report.platform === "web",
      ),
    reportCaught: (cause, context) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const report = reportOf(cause, context);

          if (!gate.admits(report, now)) return;

          // A report that cannot go out is dropped below, whatever stopped it.
          yield* Effect.promise(() =>
            withBearer(
              options,
              (bearer) =>
                sendReport(report)(bearer).pipe(
                  Effect.tapErrorTag("RateLimited", (refused) =>
                    Clock.currentTimeMillis.pipe(
                      Effect.map((refusedAt) => gate.pause(refusedAt, refused.retryAfterSeconds)),
                    ),
                  ),
                ),
              report.platform === "web",
            ),
          );
        }).pipe(
          Effect.catchCause((dropped) => Effect.logDebug("MediaServer.reportDropped", dropped)),
        ),
      ),
    // A web player's last batch goes out as its page goes away, and outlives it.
    reportClientEvents: (request) =>
      withBearer(
        options,
        (bearer) =>
          Effect.asVoid(
            postSignedIn(
              options,
              "playback.diagnostics",
              DIAGNOSTICS_ROUTES.clientEvents,
              encodeJson(ClientDiagnosticsRequest, request),
              request.platform === "web",
            )(bearer),
          ),
        request.platform === "web",
      ),
    reportAppEvents: (request) =>
      withBearer(
        options,
        postSignedIn(
          options,
          "appEvents",
          DIAGNOSTICS_ROUTES.appEvents,
          encodeJson(AppEventsRequest, request),
        ),
      ),
    // A batch the page sends as it goes away outlives it; one is at most 32 KiB.
    reportDeviceEvents: (request) =>
      withBearer(
        options,
        postSignedIn(
          options,
          "deviceEvents",
          DIAGNOSTICS_ROUTES.deviceEvents,
          encodeJson(DeviceEventsRequest, request),
          true,
        ),
      ),
  };
};
