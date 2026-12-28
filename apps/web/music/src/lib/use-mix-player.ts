import { mixId } from "@lar-media/player/home-shelves";
import type { Mix } from "@lar-media/player/home-shelves";
import { useCallback, useRef, useState } from "react";

import { usePlayTracks } from "@/components/library/cards";
import { mixSongs } from "@/lib/mix";
import { useMusic } from "@/lib/platform";

/** Which mix is reading its songs, and the activation that plays a mix. */
export interface MixPlayer {
  /** The `mixId` of the mix whose songs are on their way, or null. */
  readonly reading: string | null;
  /** Stable. Does nothing while another mix reads. */
  readonly playMix: (mix: Mix) => void;
}

/**
 * Plays a mix: reads its songs for today on this device and plays them in the order they came,
 * shuffle off. The read starts in the tap, which primes the player before any await, as every play
 * button does (`usePlayTracks`). A failed read, or a mix with no songs, shows as a failed play does.
 */
export const useMixPlayer = (): MixPlayer => {
  const music = useMusic();
  const play = usePlayTracks();
  const [reading, setReading] = useState<string | null>(null);
  // Two activations can land before the render that marks the first, so the guard can't be state.
  const busy = useRef(false);

  const playMix = useCallback(
    (mix: Mix) => {
      if (busy.current) return;

      busy.current = true;
      setReading(mixId(mix));

      void play(mixSongs(music.library.mix, mix, Date.now()), { shuffle: false }).finally(() => {
        busy.current = false;
        setReading(null);
      });
    },
    [music, play],
  );

  return { reading, playMix };
};
