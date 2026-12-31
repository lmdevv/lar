import { changesOf } from "@lar-media/photos-core/changes";
import type { PhotoChanges } from "@lar-media/photos-core/changes";
import { usePlatform } from "@lar-media/sdk/react";
import { useMemo } from "react";

import { toasts } from "./toasts";

/** The changes a person can make to photos. */
export const usePhotoChanges = (): PhotoChanges => {
  const { photos } = usePlatform();

  return useMemo(() => changesOf(photos.assets, toasts), [photos]);
};
