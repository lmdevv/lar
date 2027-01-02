import type { OnReturn } from "./returns";

const DAY = 86_400_000;

/** How long a photo of the trash still stays at the least, in words. */
export interface DaysLeft {
  /** As its tile shows it, such as `12 days`. */
  readonly short: string;
  /** As it is said, such as `12 days left`. */
  readonly spoken: string;
}

/**
 * The whole days until `goesAt`, the earliest time a photo is deleted for good. A day that has begun
 * is not counted, so the photo is never gone before the words say.
 */
export const wholeDays = (goesAt: number, now: number): number => Math.floor((goesAt - now) / DAY);

/** A number of {@link wholeDays} in words. */
export const daysText = (days: number): DaysLeft => {
  if (days < 1) return { short: "Soon", spoken: "goes soon" };

  const short = days === 1 ? "1 day" : `${days.toLocaleString()} days`;

  return { short, spoken: `${short} left` };
};

/** How long a photo that goes at `goesAt` stays from `now` on. */
export const daysLeft = (goesAt: number, now: number): DaysLeft => daysText(wholeDays(goesAt, now));

/** How long a photo of the trash still stays, as a sentence. */
export const staysText = ({ spoken }: DaysLeft): string =>
  `${spoken.charAt(0).toUpperCase()}${spoken.slice(1)}`;

/** How often the days are counted again, so a screen that stays open is behind by no more. */
const RECOUNT_MS = 60_000;

/**
 * Has the days counted again while anything shows them. All that does is told at one moment, so it
 * all says the same.
 *
 * @param onReturn - Hears a person back at the screen, which may have counted late out of sight.
 * @returns Subscribes something that shows days, until what this returns is called.
 */
export const makeRecounts = (onReturn: OnReturn): ((listener: () => void) => () => void) => {
  const listeners = new Set<() => void>();
  let stop: (() => void) | null = null;

  const recount = (): void => {
    for (const listener of listeners) listener();
  };

  const start = (): (() => void) => {
    const timer = setInterval(recount, RECOUNT_MS);
    const leave = onReturn(recount);

    return () => {
      clearInterval(timer);
      leave();
    };
  };

  return (onChange) => {
    const listener = (): void => onChange();

    listeners.add(listener);
    stop ??= start();

    return () => {
      listeners.delete(listener);

      if (listeners.size > 0) return;

      stop?.();
      stop = null;
    };
  };
};
