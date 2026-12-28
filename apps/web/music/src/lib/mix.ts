import { localDay, mixId } from "@lar-media/player/home-shelves";
import type { Mix } from "@lar-media/player/home-shelves";

import type { ArtistCard, TrackId } from "./models";

/** `music.library.mix`: a mix's songs for a local day, in the order they play. */
type ReadMix = (args: {
  readonly kind: Mix["kind"];
  readonly key: string;
  readonly day: string;
}) => Promise<{ readonly trackIds: ReadonlyArray<TrackId> }>;

/**
 * The songs `mix` plays on the local day `at` (epoch milliseconds) falls in, in their order, which
 * stays the same all that day on this device. Rejects with the read's failure, or, when the mix has
 * no songs now, with an error naming it, so the tap that played it reports either as it reports a
 * failed play.
 */
export const mixSongs = async (
  read: ReadMix,
  mix: Mix,
  at: number,
): Promise<ReadonlyArray<{ readonly id: TrackId }>> => {
  const { trackIds } = await read({ kind: mix.kind, key: mix.key, day: localDay(at) });

  if (trackIds.length === 0) throw new Error(`${mix.title} has no songs to play right now.`);

  return trackIds.map((id) => ({ id }));
};

/** `artist`'s mix, titled as Home titles it: their songs and similar ones. */
export const artistMix = (artist: Pick<ArtistCard, "id" | "name">): Mix => ({
  kind: "artist",
  key: artist.id,
  title: `${artist.name} mix`,
  artUrl: null,
});

/** Starts one mix at a time, whichever control was pressed. */
export interface MixReads {
  /** The `mixId` of the mix now starting, or null. */
  readonly current: () => string | null;
  readonly subscribe: (onChange: () => void) => () => void;
  /**
   * Runs `play` at once and holds `mix` as the current one until it settles. Answers undefined,
   * without running it, while another play holds one.
   */
  readonly start: (mix: Mix, play: () => Promise<void>) => Promise<void> | undefined;
}

/** A {@link MixReads} with no mix starting. */
export const mixReads = (): MixReads => {
  let current: string | null = null;
  const listeners = new Set<() => void>();

  const hold = (id: string | null): void => {
    current = id;

    for (const listener of listeners) listener();
  };

  return {
    current: () => current,
    subscribe: (onChange) => {
      listeners.add(onChange);

      return () => {
        listeners.delete(onChange);
      };
    },
    start: (mix, play) => {
      if (current !== null) return undefined;

      hold(mixId(mix));

      return play().finally(() => hold(null));
    },
  };
};
