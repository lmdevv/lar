import type { PictureFile } from "@lar-media/photos-core/tile";
import type { MouseEvent } from "react";

import { usePictures } from "@/library/pictures";

/**
 * What makes a link save a file. The pass in its address can have ended since the page drew it, as
 * while the device slept, and a browser only says that the download failed. So a press first has the
 * server take the address, or a new one.
 */
export const useSaving = (file: PictureFile) => {
  const { addressOf, openAddressOf } = usePictures();

  const save = async (): Promise<void> => {
    const address = await openAddressOf(file);

    if (address === null) return;

    const link = document.createElement("a");

    link.href = address;
    link.download = "";
    link.click();
  };

  return {
    href: addressOf(file) ?? undefined,
    download: true,
    onClick: (event: MouseEvent): void => {
      event.preventDefault();
      void save();
    },
  } as const;
};
