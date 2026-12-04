import type { LinkWait } from "@lar-media/mobile-core/link-wait";

import type { SettledPhase } from "./session-phase";

/**
 * What a pending invite does on the screens of `phase`, null before the server first answers:
 *
 * - `join`: signed out, the join screen shows it.
 * - `joined`: someone signed in after the join screen showed it (`joining`), so it was used.
 * - `alreadySignedIn`: someone is signed in, so it is dropped with a word why.
 * - `wait`: the server has not said who is signed in. A saved answer is not the server's, so the
 *   invite waits for it, however long, until the person forgets it or another link replaces it.
 * - `tell`: it has waited `LINK_WAIT_MS` without the server's answer, so the person is told, once,
 *   that the server isn't answering and the invite opens once it does.
 */
export type InviteStep = "join" | "joined" | "alreadySignedIn" | "wait" | "tell";

export const inviteStep = <L>(
  phase: SettledPhase | null,
  wait: LinkWait<L>,
  joining: boolean,
): InviteStep => {
  if (phase === null || (phase.kind === "ready" && phase.saved)) {
    return wait.waitedOut && !wait.told ? "tell" : "wait";
  }

  if (phase.kind === "signedOut") return "join";

  return joining ? "joined" : "alreadySignedIn";
};
