import { Image } from "expo-image";
import { useEffect, useState } from "react";

import { appKeychains } from "@/lib/keychains";
import type { SettledPhase } from "@/lib/session-phase";

import { pictureCache } from "./picture-cache";
import { forgetPictures } from "./whose";

/** How much of the phone the pictures may take. iOS also deletes them when it runs out of room. */
const MOST_ON_DISK = 500 * 1024 * 1024;

/** How many decoded pictures stay in memory, by their bytes: some screens of the timeline. */
const MOST_IN_MEMORY = 128 * 1024 * 1024;

Image.configureCache({ maxDiskSize: MOST_ON_DISK, maxMemoryCost: MOST_IN_MEMORY });

const kept = pictureCache({
  clear: async () => {
    const cleared = await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]);

    return cleared.every(Boolean);
  },
  note: appKeychains().own,
});

/** Deletes the pictures on the phone once nobody is signed in who sees photos. */
export const useForgetPictures = (phase: SettledPhase["kind"]): void => {
  useEffect(() => forgetPictures(kept, phase), [phase]);
};

/**
 * Whether the pictures on the phone are `owner`'s, after deleting those of anyone else.
 *
 * @param owner - Their name, as `ownerOf` in `whose.ts` gives it.
 */
export const useKeptPictures = (owner: string): boolean => {
  const [isOpen, setIsOpen] = useState(() => kept.isOf(owner));

  useEffect(() => {
    let isLeft = false;

    const open = async (): Promise<void> => {
      const isMine = await kept.handTo(owner);

      if (!isLeft) setIsOpen(isMine);
    };

    void open();

    return () => {
      isLeft = true;
    };
  }, [owner]);

  return isOpen;
};
