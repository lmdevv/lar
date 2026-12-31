import { mayFill } from "@lar-media/photos-core/album";
import type { Album } from "@lar-media/photos-core/album";
import type { PictureFile, Tile } from "@lar-media/photos-core/tile";
import { EllipsisVerticalIcon } from "lucide-react";
import { useState } from "react";

import { AddToAlbum } from "@/albums/on-demand";
import { useRemoveFromAlbum } from "@/albums/use-remove-from-album";
import { IconAction } from "@/view/icon-action";
import { onDemand } from "@/view/on-demand";

import type { MoreChoices } from "./more-menu";

/** The menu's button while the menu is on its way, which opens it once it is here. */
function EarlyMore({ onOpenChange }: MoreChoices) {
  return <IconAction name="More" icon={EllipsisVerticalIcon} onPress={() => onOpenChange(true)} />;
}

const MoreMenu = onDemand(async () => (await import("./more-menu")).MoreMenu, EarlyMore);

/**
 * What can be done with the open photo and albums: put it in one, and take it out of the one it is
 * open in. The clip of a Live Photo is saved from here too. Nothing is drawn when there is nothing
 * the person can do.
 *
 * @param trashed - Whether the photo is in the trash, where it is put in no album.
 * @param clip - The clip's own file; null when there is none to save.
 * @param album - The album the photo is open in, or null.
 * @param leave - Goes on to a photo beside this one, which the change takes off the album's list.
 */
export function More({
  tile,
  trashed,
  clip,
  album,
  leave,
}: {
  readonly tile: Tile;
  readonly trashed: boolean;
  readonly clip: PictureFile | null;
  readonly album: Album | null;
  readonly leave: (change: Promise<void>) => void;
}) {
  const { remove, question } = useRemoveFromAlbum(leave);
  /** The photo as it was when the person went to add it, whichever is open by the time they do. */
  const [adding, setAdding] = useState<Tile>(tile);
  const [isMenuOpen, setMenuOpen] = useState(false);
  const [open, setOpen] = useState(false);
  // Nobody passes on a photo that only an album shows them.
  const canAdd = !trashed && !tile.lent && tile.state === "ready";
  const from = !trashed && album !== null && mayFill(album) ? album : null;

  return (
    <>
      {canAdd || from !== null || clip !== null ? (
        <MoreMenu
          open={isMenuOpen}
          onOpenChange={setMenuOpen}
          onAdd={
            canAdd
              ? () => {
                  setAdding(tile);
                  setOpen(true);
                }
              : null
          }
          clip={clip}
          onRemove={from === null ? null : () => remove(from, [tile])}
        />
      ) : null}
      <AddToAlbum
        tiles={[adding]}
        open={open}
        onOpenChange={setOpen}
        onAdded={() => setOpen(false)}
      />
      {question}
    </>
  );
}
