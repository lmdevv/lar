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
