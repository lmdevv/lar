import { photoIn } from "@lar-media/photos-core/details";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { useEffect, useEffectEvent } from "react";

import { shownOf } from "./shown";
import type { Shown } from "./shown";

/**
 * Follows the open photo, and gets ready what the ones beside it need.
 *
 * @param photo - The photo the viewer rests on.
 * @param beside - The ids of those a swipe away.
 */
export const useShown = (photo: string, beside: ReadonlyArray<string>): Shown => {
  const { photos } = usePlatform();
  const read = usePlatformQuery(photos.assets.get, photoIn(photo, null));

  const preload = useEffectEvent(() => {
    for (const id of beside) void photos.assets.get.preload(photoIn(id, null));
  });

  const ids = beside.join(" ");

  useEffect(() => preload(), [ids]);

  return shownOf(read);
};
