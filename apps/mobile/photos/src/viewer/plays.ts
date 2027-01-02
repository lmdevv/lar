import type { PictureFile } from "@lar-media/photos-core/tile";

import { keyOf } from "@/library/picture-source";

/** What the person plays: the film of a video, or the clip of a Live Photo. */
export interface Plays {
  /** The photo it is of. */
  readonly id: string;
  readonly kind: "film" | "clip";
  /** The file it plays from; null until the server has said that there is one. */
  readonly file: PictureFile | null;
}

/**
 * What plays once the server has told of the photo's files. What plays already goes on when it says
 * nothing for a while, since the player would leave the screen under the finger that swipes it.
 *
 * @param file - The file there is now; null while none is known.
 */
export const playsFrom = (plays: Plays, file: PictureFile | null): Plays =>
  file === null || (plays.file !== null && keyOf(plays.file) === keyOf(file))
    ? plays
    : { ...plays, file };

/**
 * What still plays while only these photos may (`mayPlay` in `strip.ts`). The same one for no change.
 */
export const playsOn = (
  plays: Plays | null,
  pages: ReadonlyArray<{ readonly id: string }>,
): Plays | null => (plays !== null && pages.some(({ id }) => id === plays.id) ? plays : null);
