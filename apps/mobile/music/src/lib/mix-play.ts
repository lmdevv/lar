import { describeFailure } from "@lar-media/mobile-core/failure";
import { Option } from "effect";

import { withDeadline } from "@lar-media/music-core/player/deadline";
import { SERVER_AWAY } from "@/player/phone-sources";

import type { TrackId } from "@lar-media/music-core/models";

/** How long a mix's songs may take to come before the tap gives up on the server. */
const MIX_DEADLINE_MS = 10_000;

/** The line for a mix whose read found no songs. */
export const EMPTY_MIX = "No songs in this mix right now.";

/** What a tap on a mix comes to: its songs to play, or the line its alert shows. */
export type MixTap =
  | { readonly kind: "play"; readonly trackIds: ReadonlyArray<TrackId> }
  | { readonly kind: "failed"; readonly message: string };

/**
 * What a tap on a mix comes to. `read` reads its songs (`music.library.mix`), and runs only while
 * the server is `online`: a mix needs the server, so without it the tap fails at once, as a song
 * that isn't downloaded does. A read with no answer within `deadlineMs` fails the same way, and
 * its late answer plays nothing.
 */
export const tapMix = async (
  read: () => Promise<{ readonly trackIds: ReadonlyArray<TrackId> }>,
  online: boolean,
  deadlineMs: number = MIX_DEADLINE_MS,
): Promise<MixTap> => {
  if (!online) return { kind: "failed", message: SERVER_AWAY };

  try {
    const answer = await withDeadline(read(), deadlineMs);

    if (Option.isNone(answer)) return { kind: "failed", message: SERVER_AWAY };

    const { trackIds } = answer.value;

    return trackIds.length === 0
      ? { kind: "failed", message: EMPTY_MIX }
      : { kind: "play", trackIds };
  } catch (cause) {
    return { kind: "failed", message: describeFailure(cause) };
  }
};
