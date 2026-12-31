import { albumChangesOf, albumCommands } from "@lar-media/photos-core/album-changes";
import type { AlbumChanges } from "@lar-media/photos-core/album-changes";
import { usePlatform } from "@lar-media/sdk/react";
import { useMemo } from "react";

import { toasts } from "@/view/toasts";

/** The changes a person can make to albums. */
export const useAlbumChanges = (): AlbumChanges => {
  const { photos } = usePlatform();

  return useMemo(() => albumChangesOf(albumCommands(photos.albums), toasts), [photos]);
};
