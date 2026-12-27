import { createFileRoute } from "@tanstack/react-router";

import { AlbumsScreen } from "@/albums/albums-screen";
import { preloadAlbums } from "@/albums/use-albums";
import { screenRoute } from "@/view/photos-route";

/** The person's albums and those shared with them. */
export const Route = createFileRoute("/_app/albums/")({
  ...screenRoute("Albums", preloadAlbums),
  component: AlbumsScreen,
});
