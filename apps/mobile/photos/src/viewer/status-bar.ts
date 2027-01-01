/**
 * How long after a photo closed the grid under it still ignores a tap on the status bar. iOS takes a
 * tap on the top of the Back button for one too, and scrolls a while after it.
 */
export const LATE_TAP_MS = 700;

/** Says whether the grid answers a tap on the status bar by going to its top. */
export interface TopTaps {
  readonly subscribe: (onChange: () => void) => () => void;
  readonly areHeard: () => boolean;
  /** A photo opened over the grid, or is gone again. */
  readonly cover: (isCovered: boolean) => void;
  /** A view of the app's in the bar is pressed, which iOS takes for a tap on the bar too. */
  readonly pause: () => void;
}

export const makeTopTaps = (): TopTaps => {
  const listeners = new Set<() => void>();
  let areHeard = true;
  let isUnderPhoto = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const become = (next: boolean): void => {
    if (next === areHeard) return;

    areHeard = next;

    for (const listener of listeners) listener();
  };

  const hearSoon = (): void => {
    clearTimeout(timer);
    timer = setTimeout(() => become(true), LATE_TAP_MS);
  };

  return {
    subscribe: (onChange) => {
      const listener = (): void => onChange();

      listeners.add(listener);

      return () => void listeners.delete(listener);
    },
    areHeard: () => areHeard,
    cover: (isCovered) => {
      isUnderPhoto = isCovered;
      clearTimeout(timer);

      if (isCovered) become(false);
      else if (!areHeard) hearSoon();
    },
    pause: () => {
      become(false);

      if (!isUnderPhoto) hearSoon();
    },
  };
};
