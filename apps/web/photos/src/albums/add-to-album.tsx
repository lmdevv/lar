import { mayFill } from "@lar-media/photos-core/album";
import type { Album } from "@lar-media/photos-core/album";
import type { Tile } from "@lar-media/photos-core/tile";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { Dialog, DialogBody, DialogContent } from "@lar-media/ui/components/dialog";
import { Spinner } from "@lar-media/ui/components/spinner";
import { retryOf } from "@lar-media/ui/lib/pages";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { AlbumCover } from "./album-cover";
import { AlbumFacts } from "./album-facts";
import { useAlbumChanges } from "./changes";
import { NameForm } from "./name-form";
import { useAlbums } from "./use-albums";

const ROW =
  "flex w-full cursor-pointer items-center gap-3 rounded-control px-3 py-2 text-left transition-colors hover:bg-text/6 disabled:cursor-default disabled:opacity-50 disabled:hover:bg-transparent";

/**
 * The albums to pick from: those the person may add to. They are drawn once all are here, and then
 * keep their places for as long as this is open, so no other album comes under a finger or a pointer
 * that is on its way to one. One that can't be added to any more stays, and can't be pressed.
 */
function AlbumRows({ onPick }: { readonly onPick: (album: Album) => void }) {
  const albums = useAlbums();
  const retry = retryOf(albums);
  const [offered, setOffered] = useState<ReadonlyArray<Album> | null>(null);

  const all = albums.status === "ready" && albums.next.kind === "done" ? albums.rows : null;

  if (offered === null && all !== null) setOffered(all.filter(mayFill));

  const now = new Map(all?.map((album) => [album.id, album]));

  /** An album as it is now, or as it was while they load again or once it is gone. */
  const rows = (offered ?? []).map((was) => {
    const album = now.get(was.id);

    return { album: album ?? was, isOpen: all === null || (album !== undefined && mayFill(album)) };
  });

  return (
    <>
      {rows.map(({ album, isOpen }) => (
        <li key={album.id}>
          <button type="button" className={ROW} disabled={!isOpen} onClick={() => onPick(album)}>
            <AlbumCover album={album} className="size-12 shrink-0" />
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-body/body font-medium">{album.name}</span>
              <AlbumFacts album={album} />
            </span>
          </button>
        </li>
      ))}
      {offered === null && retry === null ? (
        <li className="flex justify-center py-4">
          <Spinner label="Loading" className="size-5" />
        </li>
      ) : null}
      {offered !== null || retry === null ? null : (
        <li className="flex items-center justify-between gap-3 px-3 py-2 text-label/label text-text-muted">
          Your albums didn't load
          <Button variant="ghost" size="xs" onClick={retry}>
            Try again
          </Button>
        </li>
      )}
    </>
  );
}

/** Picks an album for some photos, or makes a new one for them. */
function PickAlbum({
  open,
  tiles,
  naming,
  onName,
  onAdded,
}: {
  readonly open: boolean;
  readonly tiles: ReadonlyArray<Tile>;
  /** Whether the person is naming a new album. */
  readonly naming: boolean;
  readonly onName: () => void;
  readonly onAdded: () => void;
}) {
  const { photos } = usePlatform();
  const changes = useAlbumChanges();

  if (naming) {
    return (
      <NameForm
        open={open}
        action="Create"
        onSave={async (name) => {
          const { albumId } = await photos.albums.create({ name });

          void changes.add({ id: albumId, name }, tiles);
        }}
        onSaved={onAdded}
      />
    );
  }

  return (
    <DialogBody className="gap-3 px-3">
      <ul aria-label="Albums" className="flex flex-col">
        <li>
          <button type="button" className={ROW} onClick={onName}>
            <span className="flex size-12 shrink-0 items-center justify-center rounded-control bg-text/10">
              <PlusIcon className="size-5" strokeWidth={1.75} aria-hidden />
            </span>
            <span className="text-body/body font-medium">New album</span>
          </button>
        </li>
        <AlbumRows
          onPick={(album) => {
            void changes.add(album, tiles);
            onAdded();
          }}
        />
      </ul>
      <p className="px-3 text-label/label text-text-muted">
        Everyone in a shared album sees its photos.
      </p>
    </DialogBody>
  );
}

/**
 * The dialog that puts photos in an album.
 *
 * @param onAdded - Hears that the person picked an album, which the photos are on their way to, if
 *   the dialog is still open by then.
 */
export function AddToAlbum({
  tiles,
  open,
  onOpenChange,
  onAdded,
}: {
  readonly tiles: ReadonlyArray<Tile>;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onAdded: () => void;
}) {
  const [naming, setNaming] = useState(false);

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(isOpen) => {
        if (!isOpen) setNaming(false);
      }}
    >
      <DialogContent title={naming ? "New album" : "Add to album"} size="sm">
        <PickAlbum
          open={open}
          tiles={tiles}
          naming={naming}
          onName={() => setNaming(true)}
          onAdded={onAdded}
        />
      </DialogContent>
    </Dialog>
  );
}
