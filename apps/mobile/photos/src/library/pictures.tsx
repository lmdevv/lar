import type { OnReturn } from "@lar-media/photos-core/returns";
import type { PictureFile } from "@lar-media/photos-core/tile";
import { afterLoss, firstTry, getOver, startOver } from "@lar-media/photos-core/tries";
import type { Help, Tries } from "@lar-media/photos-core/tries";
import type { ImageSource } from "expo-image";
import { createContext, use, useEffect, useState } from "react";

import { pictureSource } from "./picture-source";
import type { SourceOf } from "./picture-source";

/** Where the app's pictures come from. */
export interface Pictures extends Help, SourceOf {
  /** Hears each time a person or the connection comes back to the app. */
  readonly onReturn: OnReturn;
}

/** The pictures of the signed-in person, for the screens under it. */
export const PicturesContext = createContext<Pictures | null>(null);

/** One picture as a screen loads it. */
export interface LoadedPicture {
  /** What the image view loads; null while there is nothing to load, or once its tries are over. */
  readonly source: ImageSource | null;
  /** Goes up each time the same source is to be loaded again. */
  readonly attempt: number;
  /** Whether the server sends the file and the phone can't read it. */
  readonly isUnreadable: boolean;
  /** To call when the source fails to load. */
  readonly onError: () => void;
}

/** Goes on from how it is with `address` by then, whatever came first; another one's stays. */
const goOn =
  (address: string, next: (now: Tries) => Tries) =>
  (now: Tries | null): Tries | null =>
    now === null || now.address !== address ? now : next(now);

/**
 * Loads one picture, and gets over what stops it as {@link getOver} says, with all its tries anew
 * when the person or the connection is back. Until something fails it does nothing at all, since a
 * screen has hundreds.
 *
 * @param file - The picture; null for none yet.
 * @throws When used outside `PicturesContext`, a programming error.
 */
export const usePicture = (file: PictureFile | null): LoadedPicture => {
  const pictures = use(PicturesContext);

  if (pictures === null) throw new Error("usePicture must be used inside PicturesContext");

  const { addressOf, whyFailed, renewPass, onReturn } = pictures;
  const [trouble, setTrouble] = useState<Tries | null>(null);
  const address = file === null ? null : addressOf(file);
  const tries = trouble !== null && trouble.address === address ? trouble : null;
  const kind = tries?.state.kind ?? "loading";
  const attempt = tries?.attempt ?? 0;
  const isTroubled = tries !== null;

  useEffect(() => {
    if (tries === null) return undefined;

    return getOver(tries, { whyFailed, renewPass }, (next) =>
      setTrouble((now) => (now === tries ? next : now)),
    );
  }, [tries, whyFailed, renewPass]);

  useEffect(() => {
    if (!isTroubled || address === null) return undefined;

    return onReturn(() => setTrouble(goOn(address, startOver)));
  }, [isTroubled, address, onReturn]);

  return {
    source: file === null || kind === "over" ? null : pictureSource(pictures, file),
    attempt,
    isUnreadable: tries?.state.kind === "over" && tries.state.why === "unreadable",
    onError: () => {
      if (address === null) return;

      setTrouble((now) => afterLoss(now?.address === address ? now : firstTry(address), attempt));
    },
  };
};
