/** What `reloadOnStaleChunk` uses of the page; the browser's own by default. */
interface Page {
  /** Where Vite dispatches `vite:preloadError`: the window. */
  readonly events: Pick<EventTarget, "addEventListener">;
  /** The tab's session storage, which may throw where the browser blocks it. */
  readonly storage: () => Pick<Storage, "getItem" | "setItem">;
  readonly reload: () => void;
  readonly now: () => number;
  /** Whether the tab is playing something, which a reload would stop. */
  readonly playing: () => boolean;
}

const RELOADED_AT = "lar-stale-build-reloaded-at";

const RELOAD_GAP_MS = 30_000;

const browserPage = (): Page => ({
  events: window,
  storage: () => window.sessionStorage,
  reload: () => {
    window.location.reload();
  },
  now: Date.now,
  // Both players report playback to the system's media controls here, the music player's
  // detached `Audio` element included.
  playing: () => "mediaSession" in navigator && navigator.mediaSession.playbackState === "playing",
});

/**
 * Reloads the tab once when a script it loads on demand is gone, as after the server updated
 * under an open tab: the reloaded page asks for the new build's scripts. A tab that already
 * reloaded this way in the last 30 seconds lets the error through instead, so a script that is
 * missing from the new build too can't reload the tab forever; without session storage it never
 * reloads. A tab that is playing lets the error through too, so a hover's preload never cuts off
 * what someone is watching or hearing. Call it before the app imports anything on demand.
 */
export const reloadOnStaleChunk = (page: Page = browserPage()): void => {
  page.events.addEventListener("vite:preloadError", (event) => {
    if (page.playing()) return;

    const now = page.now();

    try {
      const storage = page.storage();

      if (Math.abs(now - Number(storage.getItem(RELOADED_AT))) < RELOAD_GAP_MS) return;
      storage.setItem(RELOADED_AT, String(now));
    } catch {
      return;
    }

    event.preventDefault();
    page.reload();
  });
};
