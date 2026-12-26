import { PlaybackApiError } from "@lar-media/contracts/media-playback";
import { type CallError, TranscodeLabels } from "@lar-media/sdk/effect";
import type { ErrorReport } from "@lar-media/tools/error-report";
import { reportOf as callReportOf } from "@lar-media/tools/error-report";
import { Match, Predicate, Schema } from "effect";

/** The command line was wrong: an unknown command, a missing flag, or a value the schema rejects. */
export class UsageError extends Schema.TaggedError<UsageError, { readonly brand: unique symbol }>()(
  "UsageError",
  {
    message: Schema.String,
    /** The command whose help explains the fix, such as `movies titles get`. */
    command: Schema.NullOr(Schema.String),
  },
) {}

/** Reading or writing the config file failed, or it holds something the CLI cannot read. */
export class ConfigFileError extends Schema.TaggedError<
  ConfigFileError,
  { readonly brand: unique symbol }
>()("ConfigFileError", {
  path: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** The CLI is not signed in to any server yet. */
export class NotLoggedIn extends Schema.TaggedError<
  NotLoggedIn,
  { readonly brand: unique symbol }
>()("NotLoggedIn", {
  message: Schema.String,
}) {}

/** A device sign-in was denied, expired, or already used. */
export class LoginRefused extends Schema.TaggedError<
  LoginRefused,
  { readonly brand: unique symbol }
>()("LoginRefused", {
  message: Schema.String,
}) {}

/** An external program such as mpv could not be started. */
export class LaunchError extends Schema.TaggedError<
  LaunchError,
  { readonly brand: unique symbol }
>()("LaunchError", {
  program: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * The media service refused to play. `error` is the playback API's tagged error, such as
 * `UnsupportedPlayback`; `recovery` is what a player does about it (`Playback.recoveryFor`).
 */
export class PlaybackRefused extends Schema.TaggedError<
  PlaybackRefused,
  { readonly brand: unique symbol }
>()("PlaybackRefused", {
  error: PlaybackApiError,
  recovery: Schema.Literals([
    "reload-playlist",
    "renegotiate",
    "renew-token",
    "new-session",
    "retry-later",
    "unsupported",
    "fail",
  ]),
}) {
  override get message(): string {
    const { error } = this;

    return `The media service refused to play: ${
      Predicate.isTagged(error, "TranscodeFailed")
        ? `the transcode in ${error.mode} failed: ${TranscodeLabels.reasonLabel(error.reason)}`
        : error.message
    }`;
  }
}

/** `lar photos upload` could not upload every file. Its summary, on stdout, says which. */
export class UploadsFailed extends Schema.TaggedError<
  UploadsFailed,
  { readonly brand: unique symbol }
>()("UploadsFailed", {
  message: Schema.String,
}) {}

/** Every expected failure the CLI reports. */
export type CliError =
  | CallError
  | PlaybackRefused
  | UsageError
  | ConfigFileError
  | NotLoggedIn
  | LoginRefused
  | LaunchError
  | UploadsFailed;

/** Process exit codes. Stable: agents branch on them. */
export const ExitCode = {
  ok: 0,
  failed: 1,
  usage: 2,
  unauthenticated: 3,
  forbidden: 4,
  notFound: 5,
  conflict: 6,
  expired: 7,
  rateLimited: 8,
  unavailable: 9,
} as const;

/** A process exit code. */
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

/** Maps an error to its exit code. */
export const exitCodeOf: (error: CliError) => ExitCode = Match.type<CliError>().pipe(
  Match.tagsExhaustive({
    Unauthenticated: () => ExitCode.unauthenticated,
    NotLoggedIn: () => ExitCode.unauthenticated,
    LoginRefused: () => ExitCode.unauthenticated,
    Forbidden: () => ExitCode.forbidden,
    NotFound: () => ExitCode.notFound,
    InvalidArgs: () => ExitCode.usage,
    UsageError: () => ExitCode.usage,
    Conflict: () => ExitCode.conflict,
    Expired: () => ExitCode.expired,
    RateLimited: () => ExitCode.rateLimited,
    TransportError: () => ExitCode.unavailable,
    Internal: () => ExitCode.failed,
    ProtocolError: () => ExitCode.failed,
    ConfigFileError: () => ExitCode.failed,
    LaunchError: () => ExitCode.failed,
    UploadsFailed: () => ExitCode.failed,
    PlaybackRefused: (error) =>
      error.recovery === "retry-later" ? ExitCode.unavailable : ExitCode.failed,
  }),
);

/**
 * Maps an error to the `{ code, message, requestId }` report printed on stderr. A failed call
 * reads as an agent tool answers it (`@lar-media/tools`).
 */
export const reportOf: (error: CliError) => ErrorReport = Match.type<CliError>().pipe(
  Match.tagsExhaustive({
    Unauthenticated: callReportOf,
    Forbidden: callReportOf,
    NotFound: callReportOf,
    InvalidArgs: callReportOf,
    Conflict: callReportOf,
    Expired: callReportOf,
    RateLimited: callReportOf,
    Internal: callReportOf,
    TransportError: callReportOf,
    ProtocolError: callReportOf,
    UsageError: (error) => ({ code: "usage", message: error.message }),
    ConfigFileError: (error) => ({ code: "config_error", message: error.message }),
    NotLoggedIn: (error) => ({ code: "not_logged_in", message: error.message }),
    LoginRefused: (error) => ({ code: "login_refused", message: error.message }),
    LaunchError: (error) => ({ code: "launch_failed", message: error.message }),
    UploadsFailed: (error) => ({ code: "uploads_failed", message: error.message }),
    PlaybackRefused: (error) => ({
      code: `playback_${error.recovery.replaceAll("-", "_")}`,
      message: error.message,
    }),
  }),
);
