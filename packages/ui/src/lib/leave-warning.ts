import type { PlatformSdk } from "@lar-media/sdk/promise";

/**
 * How long a change waits on an open connection before closing the page asks. One on its way to a
 * healthy server is answered well within this, and the browser still sends what it was handed.
 */
export const ASK_AFTER_MS = 1_000;

/**
 * Whether the browser that names itself `userAgent` shows a question when a page asks to stay.
 * Electron shows none and leaves the window open, so a page there closes without asking.
 */
export const asksBeforeLeaving = (userAgent: string): boolean => !/\bElectron\//u.test(userAgent);

/**
 * Has `page` ask before it closes or reloads while a change a person made has not reached the
 * server (`PlatformSdk.changes`): at once while the connection is down, and once the change has
 * waited `ASK_AFTER_MS` on an open one. It listens for the page's end only while a change waits,
 * since that listener can keep a page out of the browser's back-forward cache.
 *
 * @returns Stops asking.
 */
export const askBeforeLeaving = (
  page: EventTarget,
  { changes, onConnection }: Pick<PlatformSdk, "changes" | "onConnection">,
  now: () => number = Date.now,
): (() => void) => {
  let connected = true;

  // From the start, since it tells the state only later: a change made offline asks at once.
  const stopConnection = onConnection((state) => {
    connected = state.connected;
  });

  const onLeave = (event: Event): void => {
    const since = changes.waitingSince();

    if (since === null) return;

    if (!connected || now() - since >= ASK_AFTER_MS) event.preventDefault();
  };

  const follow = (): void => {
    if (changes.waitingSince() === null) page.removeEventListener("beforeunload", onLeave);
    else page.addEventListener("beforeunload", onLeave);
  };

  const unsubscribe = changes.subscribe(follow);

  follow();

  return () => {
    unsubscribe();
    page.removeEventListener("beforeunload", onLeave);
    void stopConnection();
  };
};
