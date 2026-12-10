import type { PlaybackReporter } from "./playback-reports";
import { makePlaybackReporter } from "./playback-reports";

/** The music player's diagnostics reports in a browser tab. */
export const browserReports = (): PlaybackReporter =>
  makePlaybackReporter({ platform: "web", now: Date.now });

/**
 * Sends `reports`' queued events as the page goes away, which a batch waiting for its timer would
 * miss. Returns the stop, which sends what is queued, as a player that stops ends its start.
 */
export const flushOnPageHide = (reports: PlaybackReporter): (() => void) => {
  const flush = (): void => {
    reports.flush();
  };

  window.addEventListener("pagehide", flush);

  return () => {
    window.removeEventListener("pagehide", flush);
    reports.flush();
  };
};
