import { useLatestPlayer } from "@lar-media/player/react";
import { useCallback } from "react";

import { toastFailure } from "./action";
import { startPlay } from "./start-play";
import type { PlayOptions, PlaySource } from "./start-play";

/**
 * Starts a list of songs, optionally shuffled, reporting failures as toasts. Pass a load of the
 * songs rather than awaiting it first: the tap must reach the player before any await (see
 * `startPlay`). The function is stable and reads the player when it runs, so a list of cards or
 * rows that can play doesn't re-render on every player change.
 */
export const usePlayTracks = (): ((source: PlaySource, options?: PlayOptions) => Promise<void>) => {
  const latestPlayer = useLatestPlayer();

  return useCallback(
    async (source, options) => {
      try {
        latestPlayer().returnToQueue();
        await startPlay(latestPlayer, source, options);
      } catch (cause) {
        toastFailure(cause);
      }
    },
    [latestPlayer],
  );
};
