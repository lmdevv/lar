import type { Mix } from "@lar-media/player/home-shelves";
import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";

import { mixReads, mixSongs } from "./mix";
import { useMusic } from "./platform";
import { usePlayTracks } from "./use-play-tracks";

/** Shared by every control, since a menu unmounts as it closes, while its mix still loads. */
const reads = mixReads();

/** The mix now starting, and the ways to play one. */
export interface MixPlayer {
  /** The `mixId` of the mix now starting from any control, or null. */
  readonly reading: string | null;
  /** Stable. Does nothing while a mix is starting. */
  readonly playMix: (mix: Mix) => void;
  /** `playMix` with a loading toast, for a menu, which closes on the press. */
  readonly playMixFromMenu: (mix: Mix) => void;
}

/**
 * Plays a mix: reads its songs for today on this device and plays them in the order they came,
 * shuffle off. The read starts in the tap, which primes the player before any await, as every play
 * button does (`usePlayTracks`). A failed read, or a mix with no songs, shows as a failed play does.
 */
export const useMixPlayer = (): MixPlayer => {
  const music = useMusic();
  const play = usePlayTracks();
  const reading = useSyncExternalStore(reads.subscribe, reads.current, reads.current);

  const start = useCallback(
    (mix: Mix) =>
      reads.start(mix, () =>
        play(mixSongs(music.library.mix, mix, Date.now()), { shuffle: false }),
      ),
    [music, play],
  );

  const playMix = useCallback((mix: Mix) => void start(mix), [start]);

  const playMixFromMenu = useCallback(
    (mix: Mix) => {
      const playing = start(mix);

      if (playing !== undefined) toast.promise(playing, { loading: `Loading ${mix.title}…` });
    },
    [start],
  );

  return { reading, playMix, playMixFromMenu };
};
