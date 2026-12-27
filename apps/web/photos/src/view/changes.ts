import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { useMemo } from "react";

import { PhotoId } from "@/library/photo-id";
import type { Tile } from "@/timeline/tile";

import { idsOf, inPlace, maker, readyOf } from "./change";
import type { Change, Changed, Run, Taken, Tell } from "./change";
import { toasts } from "./toasts";

/** The server's commands that change photos, each all of the photos it is given or none. */
type Commands = Pick<PlatformSdk["photos"]["assets"], "archive" | "favorite" | "restore" | "trash">;

/** What was last asked of each photo's heart, by a press or by Undo, until the server has answered. */
const hearts = new Map<PhotoId, { readonly favorite: boolean }>();

/** Keeps what is asked of some photos' hearts until `over`, unless they are asked for more by then. */
const askHearts = async (
  ids: ReadonlyArray<PhotoId>,
  favorite: boolean,
  over: Promise<void>,
): Promise<void> => {
  const asked = { favorite };

  for (const id of ids) hearts.set(id, asked);

  try {
    await over;
  } finally {
    for (const id of ids) if (hearts.get(id) === asked) hearts.delete(id);
  }
};

/** What a person does to photos. Each says how it went, and can be taken back. */
export interface PhotoChanges {
  /** Changes the photos among `tiles` that are ready, and says how many are not. */
  readonly favorite: (tiles: ReadonlyArray<Tile>, favorite: boolean) => Promise<void>;
  /** Turns one photo's heart from what was last asked of it, and says nothing when it went well. */
  readonly turnFavorite: (tile: Tile) => Promise<void>;
  /** Moves the photos of the person's vault among `tiles`, and says that the others stay. */
  readonly archive: (tiles: ReadonlyArray<Tile>, archived: boolean) => Promise<void>;
  readonly trash: (tiles: ReadonlyArray<Tile>) => Promise<void>;
  readonly restore: (tiles: ReadonlyArray<Tile>) => Promise<void>;
}

/** Those of the person's vault: the photos of a library stay as its folder has them. */
const ofVault = (tiles: ReadonlyArray<Tile>): Taken => {
  const own = tiles.filter(({ inVault }) => inVault);
  const others = tiles.length - own.length;
  const stay = others === 1 ? "library photo stays" : "library photos stay";

  return { ids: idsOf(own), also: others === 0 ? "" : `, ${others.toLocaleString()} ${stay}` };
};

/** The changes `commands` make to photos, which `tell` tells of. */
export const changesOf = (commands: Commands, tell: Tell): PhotoChanges => {
  const make = maker(tell);

  const keep =
    (archived: boolean): Run =>
    async (photoIds) => ({ changed: await commands.archive({ photoIds, archived }) });

  const like =
    (favorite: boolean): Run =>
    async (photoIds) =>
      inPlace(await commands.favorite({ photoIds, favorite }));

  const trash: Run = async (photoIds) => ({ changed: await commands.trash({ photoIds }) });
  const restore: Run = async (photoIds) => ({ changed: await commands.restore({ photoIds }) });

  /** Back into the trash, from the shelf a photo was restored to. */
  const trashFrom =
    (shelf: Changed["shelf"]): Run =>
    async (photoIds) => ({
      changed: await commands.trash({
        photoIds,
        from: shelf === "archive" ? "archive" : "timeline",
      }),
    });

  const liking = (favorite: boolean): Change => ({
    run: like(favorite),
    done: favorite ? "added to favorites" : "removed from favorites",
    already: favorite ? "already in favorites" : "not in favorites any more",
    undo: () => like(!favorite),
    onAsk: (ids, back, over) => void askHearts(ids, favorite !== back, over),
  });

  return {
    turnFavorite: (tile) => {
      const { favorite } = hearts.get(PhotoId.make(tile.id)) ?? tile;

      return make(readyOf([tile]), liking(!favorite), true);
    },
    favorite: (tiles, favorite) => make(readyOf(tiles), liking(favorite)),
    archive: (tiles, archived) =>
      make(ofVault(tiles), {
        run: keep(archived),
        done: archived ? "archived" : "back in your timeline",
        already: archived ? "already archived" : "already in your timeline",
        undo: () => keep(!archived),
      }),
    trash: (tiles) =>
      make(ofVault(tiles), {
        run: trash,
        done: "moved to the trash",
        already: "already in the trash",
        undo: () => restore,
      }),
    restore: (tiles) =>
      make(ofVault(tiles), {
        run: restore,
        done: "restored",
        already: "already restored",
        undo: trashFrom,
      }),
  };
};

/** The changes a person can make to photos. */
export const usePhotoChanges = (): PhotoChanges => {
  const { photos } = usePlatform();

  return useMemo(() => changesOf(photos.assets, toasts), [photos]);
};
