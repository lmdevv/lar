import { useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import type { CSSProperties } from "react";

import type { LoadedFile } from "./pictures";

/** How long a browser may take to drop a request, before which a new one for its address joins it. */
const DROPPING_MS = 100;

/** Ends an image's request unless it is done; says whether there was one. */
const dropRequest = (image: HTMLImageElement): boolean => {
  if (image.complete) return false;

  image.removeAttribute("src");

  return true;
};

interface FileImageProps {
  readonly file: LoadedFile;
  /** Whether it goes before every other picture. */
  readonly first?: boolean;
  /** How many times as long as others it may take, for a file of any size. */
  readonly slow?: number | undefined;
  readonly onDrawn?: (() => void) | undefined;
  readonly className: string;
  readonly style?: CSSProperties | undefined;
}

function LoadingImage({
  file: { address, patience, onError, onStall },
  first = false,
  slow = 1,
  onDrawn,
  className,
  style,
}: FileImageProps) {
  const image = useRef<HTMLImageElement>(null);

  useLayoutEffect(() => {
    const { current: shown } = image;

    // Setting the address it has would ask for the file again.
    if (address !== null && shown?.getAttribute("src") !== address) {
      shown?.setAttribute("src", address);
    }
  }, [address]);

  // A browser goes on loading for an image that has left the page, ahead of those that came after.
  // It has left once React is done, but not when React only runs the effects again.
  // One that is loaded keeps its address, by which the browser has it at once when it is back.
  useLayoutEffect(() => {
    const { current: shown } = image;

    return () =>
      queueMicrotask(() => {
        if (shown?.isConnected === false) dropRequest(shown);
      });
  }, []);

  const stall = useEffectEvent(() => onStall());
  // Read once for each address, so a request whose time is up is never given more of it.
  const timeLeft = useEffectEvent(() => patience * slow);

  useEffect(() => {
    let timer = setTimeout(() => {
      if (image.current === null || !dropRequest(image.current)) return;

      timer = setTimeout(() => stall(), DROPPING_MS);
    }, timeLeft());

    return () => clearTimeout(timer);
  }, [address]);

  return (
    <img
      ref={image}
      alt=""
      decoding="async"
      draggable={false}
      fetchPriority={first ? "high" : "auto"}
      onLoad={onDrawn}
      onError={onError}
      className={className}
      style={style}
    />
  );
}

/** A loaded file drawn as an image, which stops loading once it leaves the page. */
export function FileImage(props: FileImageProps) {
  const { address, attempt } = props.file;

  return address === null ? null : <LoadingImage key={attempt} {...props} />;
}
