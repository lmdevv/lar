import type { SettledPhase } from "./session-phase";

/**
 * What a pending invite does on the screens of `phase`, null before the server first answers:
 *
 * - `join`: signed out, the join screen shows it.
 * - `joined`: someone signed in after the join screen showed it (`joining`), so it was used.
 * - `alreadySignedIn`: someone is signed in, so it is dropped with a word why.
 * - `wait`: the server has not said who is signed in. A saved answer is not the server's, so the
 *   invite waits for it.
 * - `unanswered`: it has waited as long as it may (`waitedOut`) without the server's answer, so it
 *   is dropped with a word.
 */
export type InviteStep = "join" | "joined" | "alreadySignedIn" | "wait" | "unanswered";

export const inviteStep = (
  phase: SettledPhase | null,
  waitedOut: boolean,
  joining: boolean,
): InviteStep => {
  if (phase === null || (phase.kind === "ready" && phase.saved)) {
    return waitedOut ? "unanswered" : "wait";
  }

  if (phase.kind === "signedOut") return "join";

  return joining ? "joined" : "alreadySignedIn";
};
