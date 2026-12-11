/*
 * When one start of a song counts as a play in the listener's history: once they heard enough of
 * it. The playback controller decides what one start is, and records each at most once.
 */

/** The longest a start must be heard before it counts as a play. */
const COUNT_AFTER_MAX_MS = 30_000;

/**
 * How much further an engine's report may put the song than the player's own clock says it could
 * have moved since the report before: reports land late, or several at once.
 */
const REPORT_SLACK_MS = 500;

/**
 * How long a start of a song must be heard before history records it as a play: half the song,
 * and at most 30 seconds. An unknown or zero duration asks for the 30 seconds.
 */
export const heardToCountMs = (durationMs: number): number =>
  durationMs > 0 ? Math.min(COUNT_AFTER_MAX_MS, durationMs / 2) : COUNT_AFTER_MAX_MS;

/**
 * How much the listener heard between two of the engine's reports of where the song is: how far it
 * moved on from `fromMs` to `toMs`, but no further than the player's own clock put it meanwhile
 * (`clockMs`, which moves only while the engine plays), give or take half a second. A pause, a
 * stall, or a sleep adds nothing, since the song stands still through it, and a stretch the app
 * slept through while the song played counts once the next report arrives. A jump the player did
 * not make itself, as a lock-screen scrub the engine reports before its command reaches the
 * player, adds next to nothing.
 */
export const heardBetween = (fromMs: number, toMs: number, clockMs: number): number =>
  Math.max(0, Math.min(toMs - fromMs, Math.max(0, clockMs - fromMs) + REPORT_SLACK_MS));
