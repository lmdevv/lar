import { isFailure } from "@lar-media/mobile-core/failure";
import type { QueryState } from "@lar-media/sdk/react";

/**
 * What a link allows: `open` shows the form, `expired` and `invalid` say why it can't be used, and
 * `failed` says the server could not be asked.
 */
export type LinkState = "loading" | "open" | "expired" | "invalid" | "failed";

/**
 * The link's state at `now`, in milliseconds since the epoch, from the core's lookup of it. The
 * core refuses a link that was used or ran out as expired, and one it does not know as not found
 * or malformed.
 */
export const linkState = (
  lookup: QueryState<{ readonly expiresAt: number }>,
  now: number,
): LinkState => {
  if (lookup.status === "loading") return "loading";

  if (lookup.status === "error") {
    if (isFailure(lookup.error, "Expired")) return "expired";

    return isFailure(lookup.error, "NotFound") || isFailure(lookup.error, "InvalidArgs")
      ? "invalid"
      : "failed";
  }

  return lookup.data.expiresAt <= now ? "expired" : "open";
};
