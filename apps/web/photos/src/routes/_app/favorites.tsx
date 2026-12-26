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

  return <PhotosScreen view="favorites" photo={photo} />;
}
