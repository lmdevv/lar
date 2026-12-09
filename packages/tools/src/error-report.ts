/**
 * How a failed command reads, as `lar call` prints it on stderr and an agent tool answers it: a
 * stable code an agent can branch on, a message for people, and the media service's request id
 * when it answered.
 */
import type { CommandError, RequestIdentity } from "@lar-media/contracts/errors";
import type { MediaRoutes } from "@lar-media/sdk/effect";
import { Match } from "effect";

/** The stable `code` and readable `message` of a failure, with `requestId` when one answered. */
export interface ErrorReport extends RequestIdentity {
  readonly code: string;
  readonly message: string;
}

const commandCode: (error: CommandError) => string = Match.type<CommandError>().pipe(
  Match.tagsExhaustive({
    Unauthenticated: () => "unauthenticated",
    Forbidden: () => "forbidden",
    NotFound: () => "not_found",
    InvalidArgs: () => "invalid_args",
    Conflict: () => "conflict",
    Expired: () => "expired",
    RateLimited: () => "rate_limited",
    Internal: () => "internal",
  }),
);

const requestIdOf = (error: RequestIdentity): RequestIdentity =>
  error.requestId === undefined ? {} : { requestId: error.requestId };

const commandReport = (error: CommandError): ErrorReport => ({
  code: commandCode(error),
  message: error.message,
  ...requestIdOf(error),
});

/**
 * The report of a command call's failure: the server's refusal by its code, `unavailable` when the
 * server could not be reached, `protocol_error` for an answer that does not match the command's
 * schema, and `config_error` for a stored session that could not be read or saved.
 */
export const reportOf: (error: MediaRoutes.MediaRouteError) => ErrorReport =
  Match.type<MediaRoutes.MediaRouteError>().pipe(
    Match.tagsExhaustive({
      Unauthenticated: commandReport,
      Forbidden: commandReport,
      NotFound: commandReport,
      InvalidArgs: commandReport,
      Conflict: commandReport,
      Expired: commandReport,
      RateLimited: commandReport,
      Internal: commandReport,
      TransportError: (error) => ({
        code: "unavailable",
        message: error.message,
        ...requestIdOf(error),
      }),
      ProtocolError: (error) => ({
        code: "protocol_error",
        message: error.message,
        ...requestIdOf(error),
      }),
      TokenStorageError: (error) => ({ code: "config_error", message: error.message }),
    }),
  );
