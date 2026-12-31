import { AlbumId } from "@lar-media/photos-core/album";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";
import { Link, useRouterState } from "@tanstack/react-router";

import { AppShell } from "@/shell/app-shell";
import { PhotosScreen } from "@/view/photos-screen";
import { Centered, FailedPhotos, WaitingPhotos } from "@/view/screen-states";

import { AlbumHeader } from "./album-header";

/** An album that was deleted, or is not this person's to see any more. */
function GoneAlbum() {
  return (
    <Centered>
      <p role="status" className="sr-only">
        This album is gone
      </p>
      <CalmState
        title="This album is gone"
        actions={
          <Link to="/albums" className={buttonVariants()}>
            Albums
          </Link>
        }
      />
    </Centered>
  );
}

/**
 * One album: what the person may do in it, and its photos. It follows the album, so one that is
 * taken away while it is open says so, and closes the photo that was open in it.
 *
 * @param albumId - The album in the address, which may name none.
 * @param photo - The id of the open photo, from the address.
 */
export function AlbumScreen({
  albumId,
  photo,
}: {
  readonly albumId: string;
  readonly photo: string | undefined;
}) {
  const { photos } = usePlatform();
  const album = usePlatformQuery(photos.albums.get, { albumId: AlbumId.make(albumId) });
  const isLeaving = useRouterState({ select: ({ status }) => status === "pending" });

  if (album.status === "success") {
    return (
      <PhotosScreen
        key={albumId}
        view={{ name: "album", album: album.data }}
        photo={photo}
        renderOver={({ count, isAll }) => (
          <AlbumHeader album={album.data} shown={isAll ? count : null} />
        )}
      />
    );
  }

  // Who deletes the album is on the way out of it, and needs no word that it is gone.
  if (album.status === "loading" || isLeaving) {
    return (
      <AppShell>
        <WaitingPhotos />
      </AppShell>
    );
  }

  return (
    <AppShell>
      {isFailure(album.error, "NotFound") ? (
        <GoneAlbum />
      ) : (
        <FailedPhotos
          title="This album didn't load"
          failure={{
            kind: "trouble",
            message: describeFailure(album.error),
            retry: album.retry,
          }}
        />
      )}
    </AppShell>
  );
}
