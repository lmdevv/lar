/** Calls a listener each time the server is in reach again, from after it was not. */
type OnConnection = (
  listener: (state: { readonly connected: boolean }) => void,
) => () => Promise<void>;

/** How long after a return the next ones wait, to be told of as one. */
const TOGETHER_MS = 10_000;

/** Hears each time a person or the connection comes back to the page. */
export type OnReturn = (listener: () => void) => () => void;

/** Those who hear of returns, and what to call at each. */
interface Returns {
  readonly listen: OnReturn;
  readonly onReturn: () => void;
}

/**
 * Tells of the first return at once, and of any that follow it closely as one, so someone who
 * switches back and forth has nothing start over each time. A return is told only to those who were
 * listening when it came, since whoever came later began after it.
 */
export const returnsTogether = (): Returns => {
  const listeners = new Set<() => void>();
  /** Those a return is yet to be told to. */
  const waiting = new Set<() => void>();
  let told = Number.NEGATIVE_INFINITY;
  let next: ReturnType<typeof setTimeout> | undefined;

  const tell = (): void => {
    next = undefined;

    if (waiting.size === 0) return;

    told = performance.now();

    for (const listener of waiting) {
      waiting.delete(listener);
      listener();
    }
  };

  return {
    listen: (listener) => {
      const heard = (): void => listener();

      listeners.add(heard);

      return () => {
        listeners.delete(heard);
        waiting.delete(heard);
      };
    },
    onReturn: () => {
      for (const listener of listeners) waiting.add(listener);

      const wait = told + TOGETHER_MS - performance.now();

      if (wait <= 0 && next === undefined) tell();
      else next ??= setTimeout(tell, wait);
    },
  };
};

/**
 * Tells every listener when the page is looked at again, the browser is online again, or the server
 * is back in reach, as {@link returnsTogether} says. It follows these only while someone listens.
 */
export const pageReturns = (onConnection: OnConnection): OnReturn => {
  const { listen, onReturn } = returnsTogether();
  let listening = 0;
  let stop: (() => void) | null = null;

  const follow = (): (() => void) => {
    const leaving = new AbortController();
    const { signal } = leaving;
    let isAway = false;

    const onVisible = (): void => {
      if (document.visibilityState === "visible") onReturn();
    };

    document.addEventListener("visibilitychange", onVisible, { signal });
    window.addEventListener("online", onReturn, { signal });

    const unfollow = onConnection(({ connected }) => {
      const isBack = connected && isAway;

      isAway = !connected;

      if (isBack) onReturn();
    });

    return () => {
      leaving.abort();
      void unfollow();
    };
  };

  return (listener) => {
    const unlisten = listen(listener);

    listening += 1;
    stop ??= follow();

    return () => {
      unlisten();
      listening -= 1;

      if (listening > 0) return;

      stop?.();
      stop = null;
    };
  };
};
