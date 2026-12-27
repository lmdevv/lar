import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform } from "@lar-media/sdk/react";
import { isFailure } from "@lar-media/ui/lib/failure";
import { useMemo } from "react";

import { mayFill } from "@/library/album";
import type { Album, AlbumId } from "@/library/album";
import { countText } from "@/library/count-text";
import type { Tile } from "@/timeline/tile";

import { idsOf, inPlace, isRefusal, maker, readyOf } from "@/view/change";
import type { Run, Taken, Tell } from "@/view/change";
import { toasts } from "@/view/toasts";

/** What an album's changes ask of the server. */
type Commands = Pick<PlatformSdk["photos"]["albums"], "addPhotos" | "removePhotos"> & {
  /** An album as it is now; null once it is gone, or not the person's to see. */
  readonly read: (albumId: AlbumId) => Promise<Pick<Album, "access" | "count"> | null>;
};

/** What a change needs of the album it is to. */
type Target = Pick<Album, "id" | "name">;

/** What a person does to the photos of an album. Each says how it went, and can be taken back. */
export interface AlbumChanges {
  /** Adds the photos among `tiles` that are ready, and says how many are not. */
  readonly add: (album: Target, tiles: ReadonlyArray<Tile>) => Promise<void>;
  /** Takes photos out. Those that are lent only the people who added them can put back. */
  readonly remove: (album: Target, tiles: ReadonlyArray<Tile>) => Promise<void>;
}

/** The most photos an album holds, by the server's rule. */
const MOST = 10_000;

/** Those of an album's photos that only it shows to the person. */
export const lentAmong = (tiles: ReadonlyArray<Tile>): ReadonlyArray<Tile> =>
  tiles.filter(({ lent }) => lent);

const staysOut = (count: number): string =>
  count === 1
    ? "1 photo stays out. Only the person who added it can put it back"
    : `${countText(count)} stay out. Only the people who added them can put them back`;

const allOf = (tiles: ReadonlyArray<Tile>): Taken => ({ ids: idsOf(tiles), also: "" });

/** The changes `commands` make to albums, which `tell` tells of. */
export const albumChangesOf = (commands: Commands, tell: Tell): AlbumChanges => {
  const make = maker(tell);

  /**
   * Runs `run` on photos of an album, and when the server refuses it, looks whether the album itself
   * is why, so its photos are not tried one by one. One with some room left takes what fits first.
   */
  const within =
    ({ id, name }: Target, run: Run): Run =>
    async (photoIds) => {
      try {
        return await run(photoIds);
      } catch (cause) {
        if (!isRefusal(cause)) throw cause;

        const album = await commands.read(id);

        if (album === null) return { closed: `${name} is gone` };

        if (!mayFill(album)) return { closed: `You can only look at ${name} now` };

        if ((album.count ?? 0) >= MOST) {
          return { closed: `${name} is full. An album holds up to ${countText(MOST)}` };
        }

        throw cause;
      }
    };

  const adding = (album: Target): Run =>
    within(album, async (photoIds) =>
      inPlace(await commands.addPhotos({ albumId: album.id, photoIds })),
    );

  const removing = (album: Target): Run =>
    within(album, async (photoIds) =>
      inPlace(await commands.removePhotos({ albumId: album.id, photoIds })),
    );

  return {
    add: (album, tiles) =>
      make(readyOf(tiles), {
        run: adding(album),
        done: `added to ${album.name}`,
        already: `already in ${album.name}`,
        undo: () => removing(album),
      }),
    remove: (album, tiles) =>
      make(allOf(tiles), {
        run: removing(album),
        done: `removed from ${album.name}`,
        already: `not in ${album.name} any more`,
        undo: () => adding(album),
        final: { ids: new Set(idsOf(lentAmong(tiles))), why: staysOut },
      }),
  };
};

/** What the changes to albums ask of the server. */
export const albumCommands = ({
  addPhotos,
  removePhotos,
  get,
}: Pick<PlatformSdk["photos"]["albums"], "addPhotos" | "removePhotos"> & {
  readonly get: (which: { readonly albumId: AlbumId }) => Promise<Album>;
}): Commands => ({
  addPhotos,
  removePhotos,
  read: async (albumId) => {
    try {
      return await get({ albumId });
    } catch (cause) {
      if (isFailure(cause, "NotFound")) return null;

      throw cause;
    }
  },
});

/** The changes a person can make to albums. */
export const useAlbumChanges = (): AlbumChanges => {
  const { photos } = usePlatform();

  return useMemo(() => albumChangesOf(albumCommands(photos.albums), toasts), [photos]);
};
