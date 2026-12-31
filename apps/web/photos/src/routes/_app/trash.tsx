import { screenView } from "@lar-media/photos-core/lists";
import { createFileRoute } from "@tanstack/react-router";

import { EmptyTrash } from "@/view/empty-trash";
import { photosRoute } from "@/view/photos-route";
import { PhotosScreen } from "@/view/photos-screen";
import { RoomLine } from "@/view/room-line";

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
      renderOver={({ count }) =>
        count > 0 ? (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 pt-2">
            <EmptyTrash />
            <RoomLine />
          </div>
        ) : null
      }
    />
  );
}
