import type { LinkWait } from "@lar-media/mobile-core/link-wait";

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
