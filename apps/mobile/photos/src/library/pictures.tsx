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

/** One file as a screen loads it. */
export interface LoadedFile {
  /** Where it is now; null while there is no pass for it, or no file. */
  readonly address: string | null;
  /** Goes up each time the same address is to be loaded again. */
  readonly attempt: number;
  /** Whether its tries are over, until the person or the connection is back. */
  readonly isOver: boolean;
  /** Whether they are since the server sends the file and the phone can't read it. */
  readonly isUnreadable: boolean;
  /** To call when it fails to load. */
  readonly onError: () => void;
  /** Gives it all its tries again, as when the person asks for it. */
  readonly retry: () => void;
}

/** One picture as a screen loads it. */
export interface LoadedPicture extends Omit<LoadedFile, "address"> {
  /** What the image view loads; null while there is nothing to load, or once its tries are over. */
  readonly source: ImageSource | null;
}

/** Goes on from how it is with `address` by then, whatever came first; another one's stays. */
const goOn =
  (address: string, next: (now: Tries) => Tries) =>
  (now: Tries | null): Tries | null =>
    now === null || now.address !== address ? now : next(now);

/**
 * The signed-in person's pictures.
 *
 * @throws When used outside `PicturesContext`, a programming error.
 */
export const usePictures = (): Pictures => {
  const pictures = use(PicturesContext);

  if (pictures === null) throw new Error("A picture must be used inside PicturesContext");

  return pictures;
};

/**
 * Loads one file, and gets over what stops it as {@link getOver} says, with all its tries anew when
 * the person or the connection is back. Until something fails it does nothing at all, since a
 * screen has hundreds.
 *
 * @param file - The file; null for none yet.
 * @throws When used outside `PicturesContext`, a programming error.
 */
export const useFile = (file: PictureFile | null): LoadedFile => {
  const { addressOf, whyFailed, renewPass, onReturn } = usePictures();
  const [trouble, setTrouble] = useState<Tries | null>(null);
  const address = file === null ? null : addressOf(file);
  const tries = trouble !== null && trouble.address === address ? trouble : null;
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
    address,
    attempt,
    isOver: tries?.state.kind === "over",
    isUnreadable: tries?.state.kind === "over" && tries.state.why === "unreadable",
    onError: () => {
      if (address === null) return;

      setTrouble((now) => afterLoss(now?.address === address ? now : firstTry(address), attempt));
    },
    retry: () => {
      if (address !== null) setTrouble(goOn(address, startOver));
    },
  };
};

/**
 * Loads one picture as {@link useFile} does, from what the phone keeps while it has it.
 *
 * @param file - The picture; null for none yet.
 * @throws When used outside `PicturesContext`, a programming error.
 */
export const usePicture = (file: PictureFile | null): LoadedPicture => {
  const pictures = usePictures();
  const { address: _, ...loaded } = useFile(file);

  return {
    ...loaded,
    source: file === null || loaded.isOver ? null : pictureSource(pictures, file),
  };
};
