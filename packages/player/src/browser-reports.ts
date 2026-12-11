import type { PlaybackReporter } from "./playback-reports";
import { makePlaybackReporter } from "./playback-reports";

/** The music player's diagnostics reports in a browser tab. */
export const browserReports = (): PlaybackReporter =>
  makePlaybackReporter({ platform: "web", now: Date.now });

/** The page events that say a tab is going away: the browser's `window` and `document`. */
export interface PageEvents {
  readonly window: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  readonly document: Pick<EventTarget, "addEventListener" | "removeEventListener"> & {
    readonly visibilityState: DocumentVisibilityState;
  };
}

/**
 * Sends `reports`' queued events as the page is hidden or goes away, which a batch waiting for its
 * timer would miss: a hidden tab may be discarded without a `pagehide`. A flush with nothing queued
 * sends nothing, so a page hidden and then closed sends its events once. Returns the stop, which
 * sends what is queued, as a player that stops ends its start.
 */
export const flushOnPageHide = (
  reports: Pick<PlaybackReporter, "flush">,
  page: PageEvents = { window, document },
): (() => void) => {
  const flush = (): void => {
    reports.flush();
  };

  const flushWhenHidden = (): void => {
    if (page.document.visibilityState === "hidden") reports.flush();
  };

  page.window.addEventListener("pagehide", flush);
  page.document.addEventListener("visibilitychange", flushWhenHidden);

  return () => {
    page.window.removeEventListener("pagehide", flush);
    page.document.removeEventListener("visibilitychange", flushWhenHidden);
    reports.flush();
  };
};
