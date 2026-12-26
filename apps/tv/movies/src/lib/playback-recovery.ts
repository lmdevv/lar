/**
 * Pure session-restart budget helper so consecutive `onNewSession` recoveries across freshly
 * constructed `PlayerController` instances cannot loop indefinitely.
 */
import { Playback } from "@lar-media/sdk/effect";

/** How far playback runs on before its session counts as recovered, and restarts count afresh. */
export const RECOVERED_AFTER_MS = 10_000;

/** Outcome of deciding whether another automatic `onNewSession` restart is allowed. */
export type SessionRestartDecision =
  | { readonly kind: "restart"; readonly nextCount: number }
  | { readonly kind: "exhausted" };

/**
 * Evaluates whether an automatic session restart is permitted given `consecutiveRestarts` so far.
 * Caps retries at `maxRestarts` (defaults to `Playback.MAX_RECOVERIES`).
 */
export const decideSessionRestart = (
  consecutiveRestarts: number,
  maxRestarts: number = Playback.MAX_RECOVERIES,
): SessionRestartDecision =>
  consecutiveRestarts >= maxRestarts
    ? { kind: "exhausted" }
    : { kind: "restart", nextCount: consecutiveRestarts + 1 };
