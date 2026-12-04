import { isFailure } from "@lar-media/mobile-core/failure";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import type { QueryState } from "@lar-media/sdk/react";

import type { SettledPhase } from "./session-phase";

/**
 * How far a pending invite got: `new`, `switching` once the signed-in person agreed to sign out
 * for it, and `joining` once the join screen showed it while signed out.
 */
export type InviteProgress = "new" | "switching" | "joining";

/**
 * What a pending invite does on the screens of `phase`, null before the server first answers:
 *
 * - `join`: signed out, the join screen shows it.
 * - `joined`: someone signed in after the join screen showed it, so it was used.
 * - `signedIn`: someone is signed in, so they are asked about it (`signedInChoice`).
 * - `signingOut`: the person agreed to sign out for it, which is under way.
 * - `noOwner`: the server has no owner yet, so no invite of it can work.
 * - `wait`: the server has not said who is signed in. A saved answer is not the server's, so the
 *   invite waits for it, however long, until the person forgets it or another link replaces it.
 * - `tell`: it has waited `LINK_WAIT_MS` without the server's answer, so the person is told, once,
 *   that the server isn't answering and the invite opens once it does.
 */
export type InviteStep =
  | "join"
  | "joined"
  | "signedIn"
  | "signingOut"
  | "noOwner"
  | "wait"
  | "tell";

export const inviteStep = <L>(
  phase: SettledPhase | null,
  wait: LinkWait<L>,
  progress: InviteProgress,
): InviteStep => {
  if (phase === null || (phase.kind === "ready" && phase.saved)) {
    return wait.waitedOut && !wait.told ? "tell" : "wait";
  }

  if (phase.kind === "signedOut") return "join";

  if (phase.kind === "createOwner") return "noOwner";

  if (progress === "joining") return "joined";

  return progress === "switching" ? "signingOut" : "signedIn";
};

/** What an invite offers, as `core.accounts.invites.lookup` shows it. */
export type InviteOffer = Awaited<ReturnType<PlatformSdk["core"]["accounts"]["invites"]["lookup"]>>;

/**
 * What a signed-in person is asked about an invite, from its lookup:
 *
 * - `wait`: the server has not answered. A saved answer may name an invite used since, so it waits
 *   for the server's.
 * - `same`: a sign-in invite for the person signed in, who has nobody to switch to.
 * - `switch`: anyone else's invite. `to` is who a sign-in invite signs in, null for a join invite,
 *   which makes someone new.
 * - `ended`: the invite no longer works: `expired` when it ran out, was used, or was revoked, else
 *   the code was never an invite.
 * - `failed`: the lookup failed for another reason, such as the server not answering.
 */
export type SignedInChoice =
  | { readonly kind: "wait" }
  | { readonly kind: "same" }
  | { readonly kind: "switch"; readonly to: string | null }
  | { readonly kind: "ended"; readonly expired: boolean }
  | { readonly kind: "failed"; readonly cause: unknown };

/** What `username`, signed in, is asked about the invite `lookup` shows. */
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
