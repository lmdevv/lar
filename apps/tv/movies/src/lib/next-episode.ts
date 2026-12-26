import type { StartedPlayback } from "@lar-media/contracts/models/playback";
import { visibleCreditsAt } from "@lar-media/contracts/segments";
import { asEpisodeId } from "@lar-media/movies-core/catalog";
import type { EpisodeId } from "@lar-media/movies-core/catalog";
import { NEXT_COUNTDOWN, inCredits } from "@lar-media/movies-core/player/next-episode";
import type { CreditsInput } from "@lar-media/movies-core/player/next-episode";

/** The file actually playing decides which episode to follow, even when a route names a show. */
export const playingEpisodeId = (
  episodeId: StartedPlayback["episodeId"] | undefined,
  extraTitle: string | undefined,
): EpisodeId | null =>
  episodeId === null || episodeId === undefined || extraTitle !== undefined
    ? null
    : asEpisodeId(episodeId);

/**
 * A visible credit block can offer Play Next even when a scene still follows it. Dismissing the
 * offer lasts until the episode ends, where the next one waits for a press.
 */
export const nextEpisodeOffer = (
  media: CreditsInput,
  options: {
    readonly available: boolean;
    readonly autoplay: boolean;
    readonly dismissed: boolean;
  },
): "hidden" | "manual" | "countdown" => {
  if (!options.available) return "hidden";

  if (options.dismissed) return media.ended ? "manual" : "hidden";

  // The end counts even when the file's length is unknown.
  if (media.ended) return options.autoplay ? "countdown" : "manual";

  if (inCredits(media)) return options.autoplay ? "countdown" : "manual";

  return media.playing && visibleCreditsAt(media.segments ?? [], media.positionSeconds * 1000)
    ? "manual"
    : "hidden";
};

/**
 * What is left of a countdown. It runs with the video, not the clock, so a stall holds it, a part
 * played again counts once, and nothing unseen is skipped. After the end, the clock takes over.
 */
export const countdownLeftMs = (countdown: {
  readonly startSeconds: number;
  readonly positionSeconds: number;
  /** How long ago the episode ended; zero until it has. */
  readonly sinceEndMs: number;
}): number => {
  const playedMs = Math.max(0, (countdown.positionSeconds - countdown.startSeconds) * 1000);

  return NEXT_COUNTDOWN.totalMs - playedMs - countdown.sinceEndMs;
};

/** Where a countdown began, and where the video stood when it closed. */
export interface ClosedCountdown {
  readonly startSeconds: number;
  readonly closedSeconds: number;
}

/** How far the video may read past its last stop and still be at that stop. */
const SAME_STOP_SECONDS = 1;

/**
 * Where a countdown opening now begins. AVPlayer stops just before it reports the end, which closes
 * the countdown like a pause; at the end, one closed at the same spot goes on.
 */
export const countdownStart = (
  media: { readonly positionSeconds: number; readonly ended: boolean },
  closed: ClosedCountdown | null,
): number =>
  closed !== null &&
  media.ended &&
  Math.abs(media.positionSeconds - closed.closedSeconds) <= SAME_STOP_SECONDS
    ? closed.startSeconds
    : media.positionSeconds;

/** Focus can move when a button appears, without anyone touching the remote. */
export const isRemoteInput = (eventType: string): boolean =>
  eventType !== "focus" && eventType !== "blur";

/** Change the episode in place, leaving its version and resume position up to the server. */
export const nextEpisodeParams = (episodeId: EpisodeId) =>
  ({ episodeId, mediaFileId: undefined, fromStart: undefined }) as const;
