import type { Album } from "@lar-media/photos-core/album";
import { lentAmong } from "@lar-media/photos-core/album-changes";
import type { Tile } from "@lar-media/photos-core/tile";
import { useState } from "react";
import type { ReactNode } from "react";

import { onDemand } from "@/view/on-demand";

import { useAlbumChanges } from "./changes";

const Question = onDemand(async () => (await import("@/view/question")).Question);

/** Photos about to be taken out of an album, some of which only other people can put back. */
interface Asked {
  readonly album: Album;
  readonly tiles: ReadonlyArray<Tile>;
}

const titleOf = (photos: number): string =>
  photos === 1 ? "Remove this photo?" : `Remove ${photos.toLocaleString()} photos?`;

const whyAsked = (photos: number, lent: number): string => {
  if (photos === 1) return "Someone else added it. Only they can put it back.";

  return lent === photos
    ? "Other people added them. Only they can put them back."
    : `Other people added ${lent.toLocaleString()} of them. Only they can put those back.`;
};

/** How photos are taken out of an album from a screen. */
interface RemoveFromAlbum {
  readonly remove: (album: Album, tiles: ReadonlyArray<Tile>) => void;
  /** The dialog that asks, to draw where the photos are. */
  readonly question: ReactNode;
}

/**
 * Takes photos out of an album. It asks first only about photos that the person could not put back,
 * since Undo brings back the others.
 *
 * @param onRemove - Hears of the change as it is made.
 */
export const useRemoveFromAlbum = (onRemove: (change: Promise<void>) => void): RemoveFromAlbum => {
  const changes = useAlbumChanges();
  const [asked, setAsked] = useState<Asked | null>(null);
  const [open, setOpen] = useState(false);

  const question =
    asked === null ? null : (
      <Question
        open={open}
        onOpenChange={setOpen}
        title={titleOf(asked.tiles.length)}
        action="Remove"
        onConfirm={() => onRemove(changes.remove(asked.album, asked.tiles))}
      >
        {whyAsked(asked.tiles.length, lentAmong(asked.tiles).length)}
      </Question>
    );

  return {
    remove: (album, tiles) => {
      if (lentAmong(tiles).length === 0) {
        onRemove(changes.remove(album, tiles));

        return;
      }

      setAsked({ album, tiles });
      setOpen(true);
    },
    question,
  };
};
