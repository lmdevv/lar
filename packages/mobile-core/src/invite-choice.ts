import type { PlatformSdk } from "@lar-media/sdk/promise";
import type { QueryState } from "@lar-media/sdk/react";

import { isFailure } from "./failure";

export type InviteOffer = Awaited<ReturnType<PlatformSdk["core"]["accounts"]["invites"]["lookup"]>>;

export type SignedInChoice =
  | { readonly kind: "wait" }
  | { readonly kind: "same" }
  | { readonly kind: "switch"; readonly to: string | null }
  | { readonly kind: "ended"; readonly expired: boolean }
  | { readonly kind: "failed"; readonly cause: unknown };

/** What a signed-in `username` is asked about the invite `lookup` shows. */
export const signedInChoice = (
  username: string,
  lookup: QueryState<InviteOffer>,
): SignedInChoice => {
  if (lookup.status === "loading") return { kind: "wait" };

  if (lookup.status === "error") {
    if (isFailure(lookup.error, "Expired")) return { kind: "ended", expired: true };

    return isFailure(lookup.error, "NotFound") || isFailure(lookup.error, "InvalidArgs")
      ? { kind: "ended", expired: false }
      : { kind: "failed", cause: lookup.error };
  }

  if (lookup.saved === true) return { kind: "wait" };

  const offer = lookup.data;

  if (offer.kind === "join") return { kind: "switch", to: null };

  // Usernames are unique whatever their case (ADR 0003).
  return offer.username.toLowerCase() === username.toLowerCase()
    ? { kind: "same" }
    : { kind: "switch", to: offer.username };
};
