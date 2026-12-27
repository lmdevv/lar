import { createFileRoute } from "@tanstack/react-router";

import { screenView } from "@/library/lists";
import { EmptyTrash } from "@/view/empty-trash";
import { photosRoute } from "@/view/photos-route";
import { PhotosScreen } from "@/view/photos-screen";

/** The photos on their way out of the person's vault. */
export const Route = createFileRoute("/_app/trash")({
  ...photosRoute("trash"),
  component: TrashScreen,
});

function TrashScreen() {
  const { photo } = Route.useSearch();

  return (
    <PhotosScreen
      view={screenView("trash")}
      photo={photo}
      renderOver={({ count }) => (count > 0 ? <EmptyTrash /> : null)}
    />
  );
}
