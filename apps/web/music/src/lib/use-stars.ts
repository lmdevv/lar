import { toastFailure } from "@/lib/action";
import type { Stars, Track } from "@/lib/models";
import { useMusic, useQueryState } from "@/lib/platform";

/** Your star rating of one song, and the change to it. */
export interface StarsState {
  /** Null for a song you have not rated, and undefined while the server has yet to say. */
  readonly stars: Stars | null | undefined;
  readonly rate: (stars: Stars | null) => Promise<void>;
}

/**
 * Your own star rating of a song, or null when the server won't say, as for a song you may no
 * longer play. The SDK shows a change at once wherever the song's rating shows, and takes it back
 * when it fails, which `rate` reports.
 */
export const useStars = (track: Pick<Track, "id">): StarsState | null => {
  const music = useMusic();
  const answer = useQueryState(music.stars.get, { trackId: track.id });

  if (answer.status === "error") return null;

  return {
    stars: answer.status === "success" ? answer.data.stars : undefined,
    rate: async (stars) => {
      try {
        await music.stars.set({ trackId: track.id, stars });
      } catch (cause) {
        toastFailure(cause);
      }
    },
  };
};
