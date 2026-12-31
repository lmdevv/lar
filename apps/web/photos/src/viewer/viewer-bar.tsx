import { momentTitle } from "@lar-media/photos-core/dates";
import type { OwnDetail, PhotoDetail } from "@lar-media/photos-core/details";
import type { PhotosView } from "@lar-media/photos-core/lists";
import type { PictureFile, Tile } from "@lar-media/photos-core/tile";
import {
  ArchiveIcon,
  ArchiveRestoreIcon,
  ArrowLeftIcon,
  DownloadIcon,
  HeartIcon,
  InfoIcon,
  RotateCcwIcon,
  Trash2Icon,
} from "lucide-react";

import { ConnectionSign } from "@/shell/connection";
import { usePhotoChanges } from "@/view/changes";
import { IconAction, IconDownload } from "@/view/icon-action";

import { More } from "./more";

/** What can be done with a photo from its screen, by where the photo is now. */
function Actions({
  view,
  shelf,
  tile,
  leave,
}: {
  readonly view: PhotosView;
  /** The shelf the photo is on now; null while it isn't known. */
  readonly shelf: OwnDetail["shelf"] | null;
  readonly tile: Tile;
  /** Goes on to a photo beside this one, which `change` takes off the screen's list. */
  readonly leave: (change: Promise<void>) => void;
}) {
  const changes = usePhotoChanges();

  /** Goes on from the photo when its change leaves the screen's list without it. */
  const move = (change: Promise<void>, leaves: boolean): void => {
    if (leaves) leave(change);
  };

  if (!tile.inVault) return null;

  if (shelf === "trash") {
    return (
      <IconAction
        name="Restore"
        icon={RotateCcwIcon}
        onPress={() => move(changes.restore([tile]), view.name === "trash")}
      />
    );
  }

  return (
    <>
      {shelf === null ? null : (
        <IconAction
          name={shelf === "archive" ? "Unarchive" : "Archive"}
          icon={shelf === "archive" ? ArchiveRestoreIcon : ArchiveIcon}
          onPress={() => move(changes.archive([tile], shelf !== "archive"), shelf === view.name)}
        />
      )}
      <IconAction
        name="Move to trash"
        icon={Trash2Icon}
        onPress={() => leave(changes.trash([tile]))}
      />
    </>
  );
}

/**
 * The bar over the photo: the way back, when it was taken, and what can be done with it. It covers
 * the page's own bar, so it too says when the server is out of reach.
 */
export function ViewerBar({
  view,
  tile,
  detail,
  original,
  clip,
  quiet,
  informed,
  onInform,
  onClose,
  leave,
}: {
  readonly view: PhotosView;
  readonly tile: Tile | null;
  readonly detail: PhotoDetail | null;
  /** The photo's own file; null while the server offers none. */
  readonly original: PictureFile | null;
  /** The clip of a Live Photo, to save; null for any other, and while the server offers none. */
  readonly clip: PictureFile | null;
  readonly quiet: boolean;
  /** Whether the details are open. */
  readonly informed: boolean;
  readonly onInform: () => void;
  readonly onClose: () => void;
  readonly leave: (change: Promise<void>) => void;
}) {
  const changes = usePhotoChanges();
  const { album, name } = view;
  const own = detail?.seenIn === "place" ? detail : null;
  // Before the server tells of the photo, the screen it is on does; an album and the favorites don't.
  const shelf = own?.shelf ?? (name === "favorites" || name === "album" ? null : name);

  return (
    <div
      data-quiet={quiet || undefined}
      className="absolute inset-x-0 top-0 z-20 flex items-center gap-1 max-[24rem]:gap-0 bg-linear-to-b from-dark-bg/80 to-transparent px-1 pt-[max(0.25rem,env(safe-area-inset-top))] pb-8 transition-opacity duration-200 data-quiet:pointer-events-none data-quiet:opacity-0 has-focus-visible:pointer-events-auto has-focus-visible:opacity-100"
    >
      <IconAction name="Back" icon={ArrowLeftIcon} onPress={onClose} />
      <p className="mr-auto hidden min-w-0 truncate px-2 text-body/body font-medium sm:block">
        {tile === null ? "" : momentTitle(tile.takenAt)}
      </p>
      <div className="ml-auto flex items-center gap-1 max-[24rem]:gap-0 sm:ml-0">
        <ConnectionSign />
        {tile !== null && !tile.lent && tile.state === "ready" && shelf !== "trash" ? (
          <IconAction
            name="Favorite"
            icon={HeartIcon}
            pressed={tile.favorite}
            onPress={() => void changes.turnFavorite(tile)}
          />
        ) : null}
        {tile === null ? null : <Actions view={view} shelf={shelf} tile={tile} leave={leave} />}
        {original === null ? null : (
          <IconDownload name="Download" icon={DownloadIcon} file={original} />
        )}
        <IconAction name="Details" icon={InfoIcon} expanded={informed} onPress={onInform} />
        {tile === null ? null : (
          <More tile={tile} trashed={shelf === "trash"} clip={clip} album={album} leave={leave} />
        )}
      </div>
    </div>
  );
}
