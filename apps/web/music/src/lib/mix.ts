import { localDay } from "@lar-media/player/home-shelves";
import type { Mix } from "@lar-media/player/home-shelves";

import type { TrackId } from "./models";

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
