import { Predicate } from "effect";
import { toast } from "sonner";

import { serverReleaseDiffers } from "./server-release";

/** The tag of an expected command failure, such as `Unauthenticated` or `Expired`. */
export type FailureTag =
  | "Unauthenticated"
  | "Forbidden"
  | "NotFound"
  | "Conflict"
  | "Expired"
  | "RateLimited"
  | "InvalidArgs"
  | "Internal";

/** Whether `cause` is the expected command failure tagged `tag`. */
export const isFailure = (cause: unknown, tag: FailureTag): boolean =>
  Predicate.isTagged(cause, tag);

/**
 * The line to show for any failure of a command or sign-in. An answer the page couldn't read while
 * the server runs another release asks for a reload, which loads the build the server serves.
 */
export const describeFailure = (cause: unknown): string => {
  if (Predicate.isTagged(cause, "TransportError")) {
    return "Can't reach the server. Check the connection and try again.";
  }

  if (Predicate.isTagged(cause, "ProtocolError") && serverReleaseDiffers()) {
    return "Lar was updated. Reload this page.";
  }

  if (
    Predicate.isTagged(cause, "ProtocolError") ||
    Predicate.isTagged(cause, "TokenStorageError")
  ) {
    return "Something went wrong. Try again.";
  }

  return cause instanceof Error && cause.message !== ""
    ? cause.message
    : "Something went wrong. Try again.";
};

/** Shows a failure as an error toast. */
export const toastFailure = (cause: unknown): void => {
  toast.error(describeFailure(cause));
};
