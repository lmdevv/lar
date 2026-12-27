import { createFileRoute } from "@tanstack/react-router";

import { photosRoute } from "@/view/photos-route";
import { PhotosScreen } from "@/view/photos-screen";

/** The photos the person keeps out of the timeline. */
export const Route = createFileRoute("/_app/archive")({
  ...photosRoute("archive"),
  component: ArchiveScreen,
});

function ArchiveScreen() {
  const { photo } = Route.useSearch();

  return <PhotosScreen view="archive" photo={photo} />;
}
