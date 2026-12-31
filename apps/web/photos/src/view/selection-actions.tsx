import type { PhotosView } from "@lar-media/photos-core/lists";
import type { Tile } from "@lar-media/photos-core/tile";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  HeartIcon,
  HeartOffIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";

import { AddSelection, AlbumSelection } from "@/albums/selection-actions";

import { usePhotoChanges } from "./changes";
import { IconAction } from "./icon-action";

/**
 * What can be done with the selected photos of a view. The archive and the trash take those of the
 * person's vault, and the favorites those that are ready, which the change says when they are not
 * all. An action is not shown when it is for none of them.
 *
 * @param onDone - Hears that the selection was put to use, and is over.
 */
export function SelectionActions({
  view,
  tiles,
  onDone,
}: {
  readonly view: PhotosView;
  readonly tiles: ReadonlyArray<Tile>;
  readonly onDone: () => void;
}) {
  const changes = usePhotoChanges();
  const hasOwn = tiles.some(({ inVault }) => inVault);
  const hasReady = tiles.some(({ state }) => state === "ready");

  const press = (change: () => Promise<void>) => () => {
    void change();
    onDone();
  };

  const { name, album } = view;

  if (album !== null) return <AlbumSelection album={album} tiles={tiles} onDone={onDone} />;

  if (name === "trash") {
    return (
      <IconAction
        name="Restore"
        icon={RotateCcwIcon}
        onPress={press(() => changes.restore(tiles))}
      />
    );
  }

  return (
    <>
      {name === "favorites" ? (
        <IconAction
          name="Remove from favorites"
          icon={HeartOffIcon}
          onPress={press(() => changes.favorite(tiles, false))}
        />
      ) : null}
      {name !== "favorites" && hasReady ? (
        <IconAction
          name="Add to favorites"
          icon={HeartIcon}
          onPress={press(() => changes.favorite(tiles, true))}
        />
      ) : null}
      {hasReady ? <AddSelection tiles={tiles} onDone={onDone} /> : null}
      {name !== "favorites" && hasOwn ? (
        <IconAction
          name={name === "archive" ? "Unarchive" : "Archive"}
          icon={name === "archive" ? ArchiveRestoreIcon : ArchiveIcon}
          onPress={press(() => changes.archive(tiles, name !== "archive"))}
        />
      ) : null}
      {hasOwn ? (
        <IconAction
          name="Move to trash"
          icon={Trash2Icon}
          onPress={press(() => changes.trash(tiles))}
        />
      ) : null}
    </>
  );
}
