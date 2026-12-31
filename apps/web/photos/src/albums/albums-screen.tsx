import type { Album } from "@lar-media/photos-core/album";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { Dialog, DialogContent } from "@lar-media/ui/components/dialog";
import { retryOf } from "@lar-media/ui/lib/pages";
import { Link, useNavigate } from "@tanstack/react-router";
import { ImagesIcon, PlusIcon } from "lucide-react";
import { useCallback, useState } from "react";

import { AppShell } from "@/shell/app-shell";
import { MoreOnView } from "@/view/more-on-view";
import { Centered, FailedPhotos, LoadTrouble, WaitingPhotos } from "@/view/screen-states";

import { AlbumCover } from "./album-cover";
import { AlbumFacts } from "./album-facts";
import { NameForm } from "./name-form";
import { useAlbums } from "./use-albums";

/** How many albums are drawn at first, and with each stretch of the page that is scrolled to. */
const STRETCH = 48;

function NewAlbum() {
  const { photos } = usePlatform();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);

  return (
    <>
      <Button variant="subtle" size="sm" onClick={() => setOpen(true)}>
        <PlusIcon strokeWidth={2} aria-hidden />
        New album
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="New album" size="sm">
          <NameForm
            open={open}
            action="Create"
            onSave={(name) => photos.albums.create({ name })}
            onSaved={({ albumId }) => navigate({ to: "/albums/$albumId", params: { albumId } })}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}

function AlbumLink({ album }: { readonly album: Album }) {
  return (
    <li>
      <Link
        to="/albums/$albumId"
        params={{ albumId: album.id }}
        className="group flex flex-col gap-2 rounded-control"
      >
        <AlbumCover album={album} className="transition-opacity group-hover:opacity-85" />
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-body/body font-semibold">{album.name}</span>
          <AlbumFacts album={album} />
        </span>
      </Link>
    </li>
  );
}

/** Every album the person sees, their own and those shared with them. */
export function AlbumsScreen() {
  const albums = useAlbums();
  const [drawn, setDrawn] = useState(STRETCH);
  const drawMore = useCallback(() => setDrawn((count) => count + STRETCH), []);
  const retry = retryOf(albums);

  if (albums.status !== "ready") {
    return (
      <AppShell title="Albums">
        {albums.status === "loading" ? (
          <WaitingPhotos />
        ) : (
          <FailedPhotos title="Your albums didn't load" failure={{ kind: "trouble", ...albums }} />
        )}
      </AppShell>
    );
  }

  const { rows, next } = albums;

  // One that is still to come can belong before those that are here.
  if (next.kind !== "done" && retry === null) {
    return (
      <AppShell title="Albums">
        <WaitingPhotos />
      </AppShell>
    );
  }

  return (
    <AppShell title="Albums">
      {rows.length === 0 && retry === null ? (
        <Centered>
          <CalmState
            visual={
              <ImagesIcon className="size-12 text-text-muted" strokeWidth={1.25} aria-hidden />
            }
            title="No albums yet"
            actions={<NewAlbum />}
          />
        </Centered>
      ) : (
        <main className="flex flex-col gap-4 px-3 pt-2 pb-[calc(var(--upload-status-height,0px)+2.5rem)]">
          <div className="flex justify-end">
            <NewAlbum />
          </div>
          <ul
            aria-label="Albums"
            className="grid grid-cols-2 gap-x-3 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] sm:gap-x-4"
          >
            {rows.slice(0, drawn).map((album) => (
              <AlbumLink key={album.id} album={album} />
            ))}
          </ul>
          {drawn < rows.length ? <MoreOnView load={drawMore} /> : null}
          {retry === null ? null : (
            <LoadTrouble
              title="Some albums didn't load"
              failure={{ kind: "trouble", message: "", retry }}
            />
          )}
        </main>
      )}
    </AppShell>
  );
}
