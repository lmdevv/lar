import { photoImagePath } from "@lar-media/contracts/photo-seal";
import { photoPass } from "@lar-media/photos-core/pass";
import type { PictureFailure } from "@lar-media/photos-core/tries";
import { usePlatform } from "@lar-media/sdk/react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import { useConnection } from "@/session/connection";
import { useMe } from "@/session/session-phase";

import { askTogether } from "./ask-together";
import { useKeptPictures } from "./kept-pictures";
import { PicturesContext } from "./pictures";
import type { Pictures } from "./pictures";
import { appReturns } from "./returns";
import { ownerOf } from "./whose";

const UNAUTHORIZED = 401;

const NOT_FOUND = 404;

/** How long the server may take to say how a file is. */
const ANSWER_MS = 15_000;

/** An image view says only that it failed, so this asks the server for the file's status. */
const askWhy = async (address: string, leaving: AbortSignal): Promise<PictureFailure> => {
  const asking = new AbortController();
  const stop = (): void => asking.abort();
  const timer = setTimeout(stop, ANSWER_MS);

  leaving.addEventListener("abort", stop);

  try {
    const { ok, status } = await fetch(address, {
      method: "HEAD",
      cache: "no-store",
      signal: asking.signal,
    });

    if (ok) return "unreadable";

    if (status === UNAUTHORIZED) return "refused";

    return status === NOT_FOUND ? "gone" : "unavailable";
  } catch {
    return "unavailable";
  } finally {
    clearTimeout(timer);
    leaving.removeEventListener("abort", stop);
  }
};

/**
 * The signed-in person's pictures from the media server, each opened by its seal and one pass, and
 * kept on the phone for this session alone. Key it by the session: another one has its own pass.
 */
export function ServerPictures({ children }: { readonly children: ReactNode }) {
  const platform = usePlatform();
  const { mediaUrl } = useConnection();
  const isOpen = useKeptPictures(ownerOf(mediaUrl, useMe()));
  const [pass] = useState(() => photoPass(() => platform.photos.images.pass()));
  const ticket = useSyncExternalStore(pass.subscribe, pass.get);
  const [whyFailed] = useState(() => askTogether(askWhy));
  const [onReturn] = useState(() => appReturns(platform.onConnection));

  useEffect(() => onReturn(pass.catchUp), [onReturn, pass]);

  const pictures = useMemo<Pictures>(
    () => ({
      addressOf: (file) =>
        ticket === null ? null : `${mediaUrl}${photoImagePath({ ...file, ticket })}`,
      isOpen,
      whyFailed,
      renewPass: pass.renew,
      onReturn,
    }),
    [mediaUrl, ticket, isOpen, whyFailed, pass, onReturn],
  );

  return <PicturesContext value={pictures}>{children}</PicturesContext>;
}
