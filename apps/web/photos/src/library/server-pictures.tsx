import { photoImagePath } from "@lar-media/contracts/photo-seal";
import { photoPass } from "@lar-media/photos-core/pass";
import type { PictureFile } from "@lar-media/photos-core/tile";
import type { PictureFailure } from "@lar-media/photos-core/tries";
import { usePlatform } from "@lar-media/sdk/react";
import { useMemo, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { MEDIA_BASE_URL } from "@/env";

import { PicturesFrom } from "./pictures";
import type { Pictures } from "./pictures";
import { pageReturns } from "./returns";

const UNAUTHORIZED = 401;

const NOT_FOUND = 404;

/** How long the server may take to say how a file is. */
const ANSWER_MS = 15_000;

/**
 * An image element says only that it failed, so this asks the server for the file's status, until
 * `leaving` says that nobody waits for it.
 */
const whyFailed = async (address: string, leaving?: AbortSignal): Promise<PictureFailure> => {
  const slow = AbortSignal.timeout(ANSWER_MS);

  try {
    const { ok, status } = await fetch(address, {
      method: "HEAD",
      cache: "no-store",
      signal: leaving === undefined ? slow : AbortSignal.any([leaving, slow]),
    });

    if (ok) return "unreadable";

    if (status === UNAUTHORIZED) return "refused";

    return status === NOT_FOUND ? "gone" : "unavailable";
  } catch {
    return "unavailable";
  }
};

const addressWith = (ticket: string | null, file: PictureFile): string | null =>
  ticket === null ? null : `${MEDIA_BASE_URL}${photoImagePath({ ...file, ticket })}`;

/** The signed-in person's pictures from the media server, each opened by its seal and one pass. */
export function ServerPictures({ children }: { readonly children: ReactNode }) {
  const platform = usePlatform();
  const [pass] = useState(() => photoPass(() => platform.photos.images.pass()));
  const ticket = useSyncExternalStore(pass.subscribe, pass.get);

  const [onReturn] = useState(() => pageReturns(platform.onConnection));

  const pictures = useMemo<Pictures>(
    () => ({
      addressOf: (file) => addressWith(ticket, file),
      openAddressOf: async (file) => {
        const address = addressWith(pass.get(), file);

        if (address !== null && (await whyFailed(address)) !== "refused") return address;

        await pass.renew();

        return addressWith(pass.get(), file);
      },
      whyFailed,
      renewPass: pass.renew,
      onReturn,
    }),
    [pass, ticket, onReturn],
  );

  return <PicturesFrom value={pictures}>{children}</PicturesFrom>;
}
