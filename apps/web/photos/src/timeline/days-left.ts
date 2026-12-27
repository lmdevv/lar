import { useSyncExternalStore } from "react";

const DAY = 86_400_000;

/** How often the days are counted again, so a page that stays open is behind by no more. */
const RECOUNT_MS = 60_000;

/** How long a photo of the trash still stays at the least, in words. */
interface DaysLeft {
  /** As its tile shows it, such as `12 days`. */
  readonly short: string;
  /** As it is said, such as `12 days left`. */
  readonly spoken: string;
}

/**
 * The whole days until `goesAt`, the earliest time a photo is deleted for good. A day that has begun
 * is not counted, so the photo is never gone before the words say.
 */
const wholeDays = (goesAt: number, now: number): number => Math.floor((goesAt - now) / DAY);

const inWords = (days: number): DaysLeft => {
  if (days < 1) return { short: "Soon", spoken: "goes soon" };

  const short = days === 1 ? "1 day" : `${days.toLocaleString()} days`;

  return { short, spoken: `${short} left` };
};

/** How long a photo that goes at `goesAt` stays from `now` on. */
export const daysLeft = (goesAt: number, now: number): DaysLeft => inWords(wholeDays(goesAt, now));

/** Everything that shows days, which is told at one moment, so it all says the same. */
const listeners = new Set<() => void>();

const recount = (): void => {
  for (const listener of listeners) listener();
};

let timer: ReturnType<typeof setInterval> | undefined;

const subscribe = (listener: () => void): (() => void) => {
  if (listeners.size === 0) {
    timer = setInterval(recount, RECOUNT_MS);
    // A page out of sight, or on a device that sleeps, may count late.
    document.addEventListener("visibilitychange", recount);
  }

  listeners.add(listener);

  return () => {
    listeners.delete(listener);

    if (listeners.size > 0) return;

    clearInterval(timer);
    document.removeEventListener("visibilitychange", recount);
  };
};

/** How long a photo of the trash stays, by the clock now; null for one that is not in the trash. */
export const useDaysLeft = (goesAt: number | null): DaysLeft | null => {
  const count = (): number | null => (goesAt === null ? null : wholeDays(goesAt, Date.now()));
  const days = useSyncExternalStore(subscribe, count, count);

  return days === null ? null : inWords(days);
};
