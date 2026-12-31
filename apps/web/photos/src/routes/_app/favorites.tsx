import { screenView } from "@lar-media/photos-core/lists";
import { createFileRoute } from "@tanstack/react-router";

import { photosRoute } from "@/view/photos-route";
import { PhotosScreen } from "@/view/photos-screen";

/** The person's favorites. */
export const Route = createFileRoute("/_app/favorites")({
  ...photosRoute("favorites"),
  component: FavoritesScreen,
});

function FavoritesScreen() {
  const { photo } = Route.useSearch();

  return <PhotosScreen view={screenView("favorites")} photo={photo} />;
}
