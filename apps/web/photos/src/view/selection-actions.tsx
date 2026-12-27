import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  HeartIcon,
  HeartOffIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";

import type { ViewName } from "@/library/lists";
import type { Tile } from "@/timeline/tile";

import { usePhotoChanges } from "./changes";
import { IconAction } from "./icon-action";

/**
 * What can be done with the selected photos of a screen. The archive and the trash take those of the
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
  readonly view: ViewName;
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

  if (view === "trash") {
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
      {view === "favorites" ? (
        <IconAction
          name="Remove from favorites"
          icon={HeartOffIcon}
          onPress={press(() => changes.favorite(tiles, false))}
        />
      ) : null}
      {view !== "favorites" && hasReady ? (
        <IconAction
          name="Add to favorites"
          icon={HeartIcon}
          onPress={press(() => changes.favorite(tiles, true))}
        />
      ) : null}
      {view !== "favorites" && hasOwn ? (
        <IconAction
          name={view === "archive" ? "Unarchive" : "Archive"}
          icon={view === "archive" ? ArchiveRestoreIcon : ArchiveIcon}
          onPress={press(() => changes.archive(tiles, view !== "archive"))}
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
