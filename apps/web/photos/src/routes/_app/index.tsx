import { createFileRoute } from "@tanstack/react-router";

import { photosRoute } from "@/view/photos-route";
import { PhotosScreen } from "@/view/photos-screen";

/** The timeline: every photo the person may see, but those they archived or put in the trash. */
export const Route = createFileRoute("/_app/")({
  ...photosRoute("timeline"),
  component: TimelineScreen,
});

function TimelineScreen() {
  const { photo } = Route.useSearch();

  return <PhotosScreen view="timeline" photo={photo} />;
}
