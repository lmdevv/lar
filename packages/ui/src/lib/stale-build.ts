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
  /** Whether the server answers the page's own address, so a reload would load it again. */
  readonly serverAnswers: () => Promise<boolean>;
  readonly sleep: (ms: number) => Promise<void>;
}

const RELOADED_AT = "lar-stale-build-reloaded-at";

const RELOAD_GAP_MS = 30_000;

const PROBE_TIMEOUT_MS = 3_000;

const PROBE_GAP_MS = 2_000;

const SERVER_WAIT_MS = 5 * 60_000;

/** A route's code could not be fetched, such as after the server updated. */
export class RouteChunkError extends Error {
  override readonly name = "RouteChunkError";
}

/**
 * Wraps the import for a code-split route before TanStack handles it. Vite handles a failed fetch
 * through `reloadOnStaleChunk` and can resolve the import without a module while it probes the
 * server. Either way, the router sees a route error instead of starting a reload of its own.
 */
export const guardRouteImport =
  <Module>(load: () => Promise<Module>) =>
  async (): Promise<Module> => {
    try {
      const module = await load();

      if (module !== undefined) return module;
    } catch (cause) {
      throw new RouteChunkError("The screen's code didn't load", { cause });
    }

    throw new RouteChunkError("The screen's code didn't load");
  };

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
  // A proxy in front of a stopped service answers with an error status, which a reload would show.
  serverAnswers: async () => {
    try {
      const response = await fetch(window.location.href, {
        cache: "no-store",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });

      return response.ok;
    } catch {
      return false;
    }
  },
  sleep: async (ms) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  },
});

/**
 * Reloads the tab once when a script it loads on demand is gone, as after the server updated
 * under an open tab: the reloaded page asks for the new build's scripts. It first waits for the
 * server to answer the page's address, asking every 2 seconds, so a tab that lost a script while
 * the server restarts reloads once it is back rather than onto the browser's error page. After 5
 * minutes without an answer it stops asking and leaves the page as it is. A tab that already
 * reloaded this way in the last 30 seconds lets the error through instead, so a script that is
 * missing from the new build too can't reload the tab forever; without session storage it never
 * reloads. A tab that is playing lets the error through too, and one that starts playing while it
 * waits doesn't reload, so a hover's preload never cuts off what someone is watching or hearing.
 * While it waits the app gets no module for the failed import and shows its own error. Call it
 * before the app imports anything on demand.
 */
export const reloadOnStaleChunk = (page: Page = browserPage()): void => {
  let waiting = false;

  const serverAnswersBy = async (giveUpAt: number): Promise<boolean> => {
    if (await page.serverAnswers()) return true;

    if (page.now() >= giveUpAt) return false;
    await page.sleep(PROBE_GAP_MS);

    return serverAnswersBy(giveUpAt);
  };

  const reloadWhenServerAnswers = async () => {
    if (!(await serverAnswersBy(page.now() + SERVER_WAIT_MS)) || page.playing()) return;

    try {
      page.storage().setItem(RELOADED_AT, String(page.now()));
    } catch {
      return;
    }

    page.reload();
  };

  page.events.addEventListener("vite:preloadError", (event) => {
    if (waiting) {
      event.preventDefault();

      return;
    }

    if (page.playing()) return;

    try {
      if (Math.abs(page.now() - Number(page.storage().getItem(RELOADED_AT))) < RELOAD_GAP_MS) {
        return;
      }
    } catch {
      return;
    }

    event.preventDefault();
    waiting = true;
    void reloadWhenServerAnswers().finally(() => {
      waiting = false;
    });
  });
};
