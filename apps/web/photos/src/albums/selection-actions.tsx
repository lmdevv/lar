import type { Album } from "@lar-media/photos-core/album";
import { lentAmong } from "@lar-media/photos-core/album-changes";
import type { Tile } from "@lar-media/photos-core/tile";
import { ImageMinusIcon, ImagePlusIcon } from "lucide-react";
import { useState } from "react";

import { IconAction } from "@/view/icon-action";

import { AddToAlbum } from "./on-demand";
import { useRemoveFromAlbum } from "./use-remove-from-album";

/** Puts the selected photos in an album, which the person picks. */
export function AddSelection({
  tiles,
  onDone,
}: {
  readonly tiles: ReadonlyArray<Tile>;
  readonly onDone: () => void;
}) {
  const [open, setOpen] = useState(false);

  return (
    <>
      <IconAction name="Add to album" icon={ImagePlusIcon} onPress={() => setOpen(true)} />
      <AddToAlbum tiles={tiles} open={open} onOpenChange={setOpen} onAdded={onDone} />
    </>
  );
}

/**
 * What can be done with the selected photos of an album. Those that are lent go into no other album,
 * since the server lets nobody pass on what they see only there, so with one of them none is offered.
 */
export function AlbumSelection({
  album,
  tiles,
  onDone,
}: {
  readonly album: Album;
  readonly tiles: ReadonlyArray<Tile>;
  readonly onDone: () => void;
}) {
  const { remove, question } = useRemoveFromAlbum((change) => {
    void change;
    onDone();
  });

  return (
    <>
      {lentAmong(tiles).length === 0 ? <AddSelection tiles={tiles} onDone={onDone} /> : null}
      <IconAction
        name="Remove from album"
        icon={ImageMinusIcon}
        onPress={() => remove(album, tiles)}
      />
      {question}
    </>
  );
}
