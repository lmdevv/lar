import { setMediaSessionHandlers, showNowPlaying } from "./media-session";
import type { NowPlayingControls } from "./playback-controller";

/** The browser's Media Session adapter, prefixing cover art URLs with `baseUrl`. */
export const browserNowPlaying = (baseUrl: string): NowPlayingControls => ({
  setHandlers: setMediaSessionHandlers,
  show: (track, playing, positionMs) => {
    showNowPlaying(
      track === null
        ? null
        : {
            ...track,
            artUrl: track.artUrl === null ? null : `${baseUrl}${track.artUrl}`,
          },
      playing,
      positionMs,
    );
  },
  // Media Session handlers run on the page's own thread, in order with its other commands.
  commanded: () => {},
});
