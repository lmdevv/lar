import { screenView } from "@lar-media/photos-core/lists";
import { createFileRoute } from "@tanstack/react-router";

import { photosRoute } from "@/view/photos-route";
import { PhotosScreen } from "@/view/photos-screen";
import { RoomLine } from "@/view/room-line";

/** The timeline: every photo the person may see, but those they archived or put in the trash. */
export const Route = createFileRoute("/_app/")({
  ...photosRoute("timeline"),
  component: TimelineScreen,
});

function TimelineScreen() {
  const { photo } = Route.useSearch();

  return (
    <PhotosScreen
      view={screenView("timeline")}
      photo={photo}
      renderOver={() => (
        // It lies in the room over the first month's name, so nothing moves when it comes.
        <div className="relative h-0">
          <div className="absolute inset-x-3 top-1">
            <RoomLine onlyOfLimit />
          </div>
        </div>
      )}
    />
  );
}
