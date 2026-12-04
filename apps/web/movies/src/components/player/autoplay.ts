import { NEXT_EPISODE_COUNTDOWN_MS } from "@lar-media/contracts/clock";

/** The countdown before the next episode plays, and how often it ticks. */
export const AUTOPLAY_COUNTDOWN = { totalMs: NEXT_EPISODE_COUNTDOWN_MS, stepMs: 1_000 } as const;
