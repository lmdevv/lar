import type { SettledPhase } from "@/lib/session-phase";

import type { PictureCache } from "./picture-cache";

/** How soon a picture is on disk that had just arrived when the last screen with pictures closed. */
const LATE_MS = 2000;

/** Whether someone is signed in who sees photos, in each phase with screens. */
const IS_SOMEONES: Readonly<Record<SettledPhase["kind"], boolean>> = {
  disconnected: false,
  signedOut: false,
  needsOwner: false,
  withoutPhotos: false,
  // The server is silent, and whoever was signed in still is.
  unreachable: true,
  ready: true,
};

/**
 * Deletes the pictures on the phone in a phase in which nobody is signed in who sees photos, and
 * once more for the ones that were still on their way. Answers how to call the second time off.
 */
export const forgetPictures = (
  kept: PictureCache,
  phase: SettledPhase["kind"],
): (() => void) | undefined => {
  if (IS_SOMEONES[phase]) return undefined;

  void kept.handTo(null);

  const timer = setTimeout(() => void kept.handTo(null), LATE_MS);

  return () => clearTimeout(timer);
};

/**
 * Whose pictures the phone keeps, as its note names them: one session's on one server, so that
 * the same person's next session starts without any.
 */
export const ownerOf = (mediaUrl: string, { sessionId }: { readonly sessionId: string }): string =>
  `${mediaUrl}#${sessionId}`;
