import { daysText, wholeDays } from "@lar-media/photos-core/days-left";
import type { DaysLeft } from "@lar-media/photos-core/days-left";
import { useSyncExternalStore } from "react";

/** How often the days are counted again, so a page that stays open is behind by no more. */
const RECOUNT_MS = 60_000;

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

  return days === null ? null : daysText(days);
};
