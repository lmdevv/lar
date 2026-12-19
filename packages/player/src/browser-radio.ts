import { primeInGesture } from "./prime-audio";
import type { RadioDevice } from "./radio-stream";

/** A live element is released on pause. Resuming always requests a fresh live edge. */
export const browserRadio = (): RadioDevice => {
  let primed: HTMLAudioElement | undefined;

  return {
    prime: () => {
      if (primed !== undefined) return;
      primed = new Audio();
      primeInGesture(primed);
    },
    fetch: (url, options) => fetch(url, options),
    start: (url, station, volume, report) => {
      const audio = primed ?? new Audio();
      primed = undefined;
      audio.volume = volume;
      const listeners = new AbortController();
      const { signal } = listeners;
      audio.addEventListener(
        "playing",
        () => {
          if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
          report("playing");
        },
        { signal },
      );
      audio.addEventListener("waiting", () => report("buffering"), { signal });
      audio.addEventListener("pause", () => report(audio.ended ? "error" : "paused"), { signal });

      const failed = () => {
        if (signal.aborted) return;
        report(
          "error",
          audio.error?.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED
            ? "This browser can’t play the station’s stream format."
            : undefined,
        );
      };

      audio.addEventListener("error", failed, { signal });
      audio.addEventListener("ended", () => report("error"), { signal });
      audio.src = url;
      void audio.play().catch(failed);

      const title = (track: string | null, details = station) => {
        if ("mediaSession" in navigator && typeof MediaMetadata !== "undefined") {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: track ?? details.name,
            artist: track === null ? "Live radio" : details.name,
            artwork: details.artUrl === null ? [] : [{ src: details.artUrl }],
          });
        }
      };

      title(null);

      return {
        setVolume: (value) => {
          audio.volume = value;
        },
        title,
        close: () => {
          listeners.abort();
          audio.pause();
          audio.removeAttribute("src");
          audio.load();

          if ("mediaSession" in navigator) {
            navigator.mediaSession.metadata = null;
            navigator.mediaSession.playbackState = "none";
          }
        },
      };
    },
  };
};
