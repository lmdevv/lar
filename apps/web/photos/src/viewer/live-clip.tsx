import type { Size } from "@lar-media/photos-core/frame";
import type { PictureFile } from "@lar-media/photos-core/tile";
import { Spinner } from "@lar-media/ui/components/spinner";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";

import { useFile } from "@/library/pictures";

/** Lets an element go of its file, which it would otherwise go on loading. */
export const letGo = (film: HTMLVideoElement): void => {
  film.removeAttribute("src");
  film.load();
};

/**
 * The clip of a Live Photo, which plays once in the photo's place as soon as it is there. The photo
 * shows until the first picture of the clip does, with a ring that says it is loading. Key it by the
 * file.
 *
 * @param file - The copy browsers play, or the clip itself until there is one.
 * @param box - How large the photo is drawn, which the clip fills.
 * @param onEnd - Hears that it is over, or was stopped by the browser.
 * @param onTrouble - Hears that it can't play here.
 */
export function LiveClip({
  file,
  box,
  onEnd,
  onTrouble,
}: {
  readonly file: PictureFile;
  readonly box: Size;
  readonly onEnd: () => void;
  readonly onTrouble: () => void;
}) {
  const video = useRef<HTMLVideoElement | null>(null);
  const { address, attempt, patience, retry, onError, onStall } = useFile(file);
  const [drawn, setDrawn] = useState(false);
  /** Whether it waits for its file, at first or on the way, or for another try at it. */
  const [waiting, setWaiting] = useState(true);
  const silence = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const attach = useCallback((film: HTMLVideoElement) => {
    video.current = film;

    return () => {
      video.current = null;
      clearTimeout(silence.current);
      letGo(film);
    };
  }, []);

  /** Gives the file up when it has nothing to say for too long, while the clip waits for it. */
  const awaitMore = (): void => {
    clearTimeout(silence.current);
    silence.current = setTimeout(() => {
      const { current: film } = video;

      if (film === null || film.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return;

      letGo(film);
      onStall();
    }, patience);
  };

  const begin = useEffectEvent(async () => {
    const { current: film } = video;

    if (film === null || address === null) return;

    film.src = address;
    awaitMore();

    try {
      await film.play();
    } catch (error) {
      // Another address took the place of this one, or its loss is heard as `error`.
      if (error instanceof DOMException && error.name === "NotAllowedError") onEnd();
    }
  });

  useEffect(() => void begin(), [address, attempt]);

  const giveUp = useEffectEvent(() => onTrouble());
  const isOver = retry !== null && address === null;

  // Its tries are over. A person who presses again starts them anew.
  useEffect(() => {
    if (isOver) giveUp();
  }, [isOver]);

  return (
    <>
      <video
        ref={attach}
        data-slot="clip"
        playsInline
        preload="auto"
        aria-hidden
        tabIndex={-1}
        onError={() => {
          setWaiting(true);
          onError();
        }}
        onProgress={awaitMore}
        onWaiting={() => {
          setWaiting(true);
          awaitMore();
        }}
        onLoadedMetadata={({ currentTarget }) => {
          // The browser would play its sound alone, since it has no decoder for the picture.
          if (currentTarget.videoWidth === 0) onTrouble();
        }}
        onPlaying={() => {
          setDrawn(true);
          setWaiting(false);
        }}
        onPause={({ currentTarget }) => {
          // Chromium also pauses a clip whose file failed, which may still come.
          if (currentTarget.error === null) onEnd();
        }}
        onEnded={onEnd}
        className="pointer-events-none absolute top-1/2 left-1/2 -translate-1/2 object-cover not-data-drawn:opacity-0"
        data-drawn={drawn || undefined}
        style={box}
      />
      {/* Shows after a moment, since most waits are over by then. */}
      {waiting ? (
        <Spinner
          label="Loading"
          className="pointer-events-none absolute top-1/2 left-1/2 size-10 -translate-1/2 transition-opacity delay-300 starting:opacity-0"
        />
      ) : null}
    </>
  );
}
