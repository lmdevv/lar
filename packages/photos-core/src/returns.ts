/** Calls a listener each time the server is in reach again, from after it was not. */
export type OnConnection = (
  listener: (state: { readonly connected: boolean }) => void,
) => () => Promise<void>;

/** How long after a return the next ones wait, to be told of as one. */
const TOGETHER_MS = 10_000;

/** A moment by both of a device's clocks. */
interface Moment {
  readonly steady: number;
  readonly wall: number;
}

const now = (): Moment => ({ steady: performance.now(), wall: Date.now() });

/**
 * How long ago `then` was. The steady clock of an iPhone stops while the phone sleeps, and the wall
 * clock can be set back, so it is the longer of what the two say.
 */
const since = (then: Moment | null): number => {
  if (then === null) return Number.POSITIVE_INFINITY;

  const { steady, wall } = now();

  return Math.max(steady - then.steady, wall - then.wall);
};

/** Hears each time a person or the connection comes back to the client. */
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
  let told: Moment | null = null;
  let next: ReturnType<typeof setTimeout> | undefined;

  const tell = (): void => {
    clearTimeout(next);
    next = undefined;

    if (waiting.size === 0) return;

    told = now();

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

      const wait = TOGETHER_MS - since(told);

      // A timer of an iPhone stands still while the phone sleeps, so one can be set though it is time.
      if (wait <= 0) tell();
      else next ??= setTimeout(tell, wait);
    },
  };
};

/**
 * Calls `onReturn` each time a person comes back to the client, or the device to its network, until
 * what it returns is called.
 */
type FollowPresence = (onReturn: () => void) => () => void;

/**
 * Tells every listener when a person is back, or the server is back in reach, as
 * {@link returnsTogether} says. It follows these only while someone listens.
 */
export const returnsOf = (followPresence: FollowPresence, onConnection: OnConnection): OnReturn => {
  const { listen, onReturn } = returnsTogether();
  let listening = 0;
  let stop: (() => void) | null = null;

  const follow = (): (() => void) => {
    const leave = followPresence(onReturn);
    let isAway = false;

    const unfollow = onConnection(({ connected }) => {
      const isBack = connected && isAway;

      isAway = !connected;

      if (isBack) onReturn();
    });

    return () => {
      leave();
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
