import { AlbumId } from "@lar-media/photos-core/album";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { createFileRoute } from "@tanstack/react-router";

import { AlbumScreen } from "@/albums/album-screen";
import { preloadAlbum } from "@/library/lists";
import { photoSearch, screenRoute } from "@/view/photos-route";

/** The photos of one album, whose name the tab does not tell. */
export const Route = createFileRoute("/_app/albums/$albumId")({
  ...screenRoute("Album", (platform: PlatformSdk, params: { readonly albumId: string }) =>
    preloadAlbum(platform, AlbumId.make(params.albumId)),
  ),
  validateSearch: photoSearch,
  component: AlbumRoute,
});

function AlbumRoute() {
  const { albumId } = Route.useParams();
  const { photo } = Route.useSearch();

  return <AlbumScreen albumId={albumId} photo={photo} />;
}
