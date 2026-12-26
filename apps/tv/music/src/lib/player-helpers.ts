import { keychainKey } from "@lar-media/mobile-core/records";

/**
 * Valid Expo SecureStore key scoped to `prefix`, `mediaUrl`, and `userId` so resume points,
 * unsent listens, and local quality fallbacks persist across launches and stay isolated per user
 * on shared Apple TVs.
 */
export const tvMusicStorageKey = (
  prefix: "tv.music.resume" | "tv.music.listens" | "tv.music.quality",
  mediaUrl: string,
  userId: string,
): string => keychainKey(prefix, mediaUrl, userId);

/** Songs `music.queue.play` takes at most. */
const PLAY_MAX = 2000;

/** Songs one play command lists, and which of them starts. */
export interface PlayWindow {
  readonly trackIds: ReadonlyArray<string>;
  readonly index: number | undefined;
}

/** A list cut to what one play command takes, around the song at `index`. */
export const playWindow = (
  trackIds: ReadonlyArray<string>,
  index: number | undefined,
): PlayWindow => {
  if (trackIds.length <= PLAY_MAX) return { trackIds, index };

  const start = Math.min(index ?? 0, trackIds.length - PLAY_MAX);

  return {
    trackIds: trackIds.slice(start, start + PLAY_MAX),
    index: index === undefined ? undefined : index - start,
  };
};

/** Chooses the starting index for playing a list: random when shuffling from the top. */
export const pickStartIndex = (
  length: number,
  index: number | undefined,
  shuffle: boolean,
  random: () => number = Math.random,
): number => {
  if (length <= 0) return 0;

  if (index !== undefined) return Math.min(Math.max(0, Math.trunc(index)), length - 1);

  return shuffle ? Math.min(length - 1, Math.floor(random() * length)) : 0;
};
