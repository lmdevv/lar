import { NEXT_EPISODE_COUNTDOWN_MS, creditsStartMs } from "@lar-media/contracts/clock";
import type { MediaSegment } from "@lar-media/contracts/segments";

import type { Episode } from "../catalog";
import { formatRuntime } from "../format";

/** The countdown before the next episode plays, and how often it ticks. */
export const NEXT_COUNTDOWN = { totalMs: NEXT_EPISODE_COUNTDOWN_MS, stepMs: 1_000 } as const;

/** Where playback is, as the card reads it. */
export interface CreditsInput {
  readonly positionSeconds: number;
  readonly durationSeconds: number;
  readonly playing: boolean;
  readonly ended: boolean;
  readonly segments?: readonly MediaSegment[];
}

/** Whether playback is in the credits: playing near the end, or at the end. */
export const inCredits = ({
  positionSeconds,
  durationSeconds,
  playing,
  ended,
  segments,
}: CreditsInput): boolean =>
  durationSeconds > 0 &&
  (ended ||
    (playing && positionSeconds * 1000 >= creditsStartMs(durationSeconds * 1000, segments)));

/** Whole seconds left on the countdown, rounded up: `Next Episode in 8s`. */
export const secondsLeft = (countdownMs: number): number =>
  Math.max(0, Math.ceil(countdownMs / 1000));

const seasonAndEpisode = (episode: Pick<Episode, "seasonNumber" | "episodeNumber">): string =>
  `S${String(episode.seasonNumber)}, E${String(episode.episodeNumber)}`;

/** An episode under its show's name, in the player: `S1, E2 · Half Loop`. */
export const episodeLine = (
  episode: Pick<Episode, "seasonNumber" | "episodeNumber" | "name">,
): string => `${seasonAndEpisode(episode)} · ${episode.name}`;

/** The card's line under the episode name: `S2, E4 · 49m`. */
export const nextEpisodeFacts = (
  episode: Pick<Episode, "seasonNumber" | "episodeNumber" | "runtimeMs">,
): string => {
  const code = seasonAndEpisode(episode);

  return episode.runtimeMs === null || episode.runtimeMs <= 0
    ? code
    : `${code} · ${formatRuntime(episode.runtimeMs)}`;
};
