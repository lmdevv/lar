import { returnsOf } from "@lar-media/photos-core/returns";
import type { OnConnection, OnReturn } from "@lar-media/photos-core/returns";

/** Tells when the page is looked at again, or the browser is online again. */
const followPage = (onReturn: () => void): (() => void) => {
  const leaving = new AbortController();
  const { signal } = leaving;

  const onVisible = (): void => {
    if (document.visibilityState === "visible") onReturn();
  };

  document.addEventListener("visibilitychange", onVisible, { signal });
  window.addEventListener("online", onReturn, { signal });

  return () => leaving.abort();
};

/** Tells of each return to the page, and of the server's return in reach. */
export const pageReturns = (onConnection: OnConnection): OnReturn =>
  returnsOf(followPage, onConnection);
