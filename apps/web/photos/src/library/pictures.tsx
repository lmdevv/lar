import type { OnReturn } from "@lar-media/photos-core/returns";
import type { PictureFile } from "@lar-media/photos-core/tile";
import {
  afterLoss,
  afterStall,
  firstTry,
  getOver,
  patienceFor,
  startOver,
} from "@lar-media/photos-core/tries";
import type { Help, Tries } from "@lar-media/photos-core/tries";
import { createContext, use, useEffect, useState } from "react";
import type { ReactNode } from "react";

/** Where the page's pictures come from. */
export interface Pictures extends Help {
  /** A file's address now; null while there is no pass for it yet. */
  readonly addressOf: (file: PictureFile) => string | null;
  /** A file's address once the server takes it, with a new pass when it refuses the last one. */
  readonly openAddressOf: (file: PictureFile) => Promise<string | null>;
  /** Hears each time a person or the connection comes back to the page. */
  readonly onReturn: OnReturn;
}

const PicturesContext = createContext<Pictures | null>(null);

/** Gives the screens under it `value`'s pictures. */
export function PicturesFrom({
  value,
  children,
}: {
  readonly value: Pictures;
  readonly children: ReactNode;
}) {
  return <PicturesContext value={value}>{children}</PicturesContext>;
}

/** The page's pictures. */
export const usePictures = (): Pictures => {
  const pictures = use(PicturesContext);

  if (pictures === null) throw new Error("usePictures must be used inside PicturesFrom");

  return pictures;
};

/** One file as a page loads it. */
export interface LoadedFile {
  /** Its address; null while there is none, or once its tries are over. */
  readonly address: string | null;
  /** Goes up each time the same address is to be loaded again. */
  readonly attempt: number;
  /** Whether the server sends the file and the browser can't read it. */
  readonly unreadable: boolean;
  /** How long nothing may come of the address, in milliseconds. */
  readonly patience: number;
  /** Loads it again at once, with all its tries; null while it is loading, or loaded. */
  readonly retry: (() => void) | null;
  /** To call when the address fails to load. */
  readonly onError: () => void;
  /** To call when nothing came for longer than `patience`. */
  readonly onStall: () => void;
}

/** Goes on from how it is with `address` by then, whatever came first; another one's stays. */
const goOn =
  (address: string | null, next: (now: Tries) => Tries) =>
  (now: Tries | null): Tries | null =>
    now === null || now.address !== address ? now : next(now);

/**
 * Loads one file and gets over what stops it, as {@link getOver} says, with all its tries anew when
 * the person or the connection is back. `file` may be a new object on every render.
 */
export const useFile = (file: PictureFile | null): LoadedFile => {
  const { addressOf, whyFailed, renewPass, onReturn } = usePictures();
  const address = file === null ? null : addressOf(file);
  const [tries, setTries] = useState<Tries | null>(null);
  let current = tries;

  if ((tries?.address ?? null) !== address) {
    current = address === null ? null : firstTry(address);
    setTries(current);
  }

  useEffect(() => {
    if (tries === null) return undefined;

    return getOver(tries, { whyFailed, renewPass }, (next) =>
      setTries((now) => (now === tries ? next : now)),
    );
  }, [tries, whyFailed, renewPass]);

  useEffect(() => onReturn(() => setTries(goOn(address, startOver))), [onReturn, address]);

  const state = current?.state.kind ?? "loading";
  const attempt = current?.attempt ?? 0;

  return {
    address: state === "over" ? null : address,
    attempt,
    unreadable: current?.state.kind === "over" && current.state.why === "unreadable",
    patience: current === null ? 0 : patienceFor(current),
    retry: state === "loading" ? null : () => setTries(goOn(address, startOver)),
    onError: () => setTries(goOn(address, (now) => afterLoss(now, attempt))),
    onStall: () => setTries(goOn(address, (now) => afterStall(now, attempt))),
  };
};
