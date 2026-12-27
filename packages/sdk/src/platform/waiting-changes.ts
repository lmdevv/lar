/** The changes a person made on this client that the server has yet to answer. */
export interface WaitingChanges {
  /** When the oldest one still waiting went out, in epoch milliseconds; null when none waits. */
  readonly waitingSince: () => number | null;
  /** Calls `listener` each time `waitingSince` changes, until the returned function stops it. */
  readonly subscribe: (listener: () => void) => () => void;
}

interface TrackedChanges extends WaitingChanges {
  /**
   * Counts `change` as waiting from now until it settles. Answers as `change` does, so a failure
   * the caller leaves uncaught stays an unhandled rejection of the page.
   */
  readonly track: <A>(change: Promise<A>) => Promise<A>;
  /** Stops counting every change that waits now. */
  readonly forget: () => void;
}

/** Counts changes by the clock `now`; none waits at first. */
export const waitingChanges = (now: () => number): TrackedChanges => {
  // In the order they went out, so the first is the oldest.
  const waiting = new Set<{ readonly since: number }>();
  const listeners = new Set<() => void>();
  let oldest: number | null = null;

  const update = (): void => {
    const [first] = waiting;
    const next = first?.since ?? null;

    if (next === oldest) return;
    oldest = next;

    for (const listener of listeners) listener();
  };

  return {
    waitingSince: () => oldest,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    track: (change) => {
      const entry = { since: now() };

      const settled = (): void => {
        waiting.delete(entry);
        update();
      };

      waiting.add(entry);
      update();

      return change.finally(settled);
    },
    forget: () => {
      waiting.clear();
      update();
    },
  };
};
