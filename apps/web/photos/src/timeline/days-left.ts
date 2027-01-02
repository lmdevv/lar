import { daysText, makeRecounts, wholeDays } from "@lar-media/photos-core/days-left";
import type { DaysLeft } from "@lar-media/photos-core/days-left";
import { useSyncExternalStore } from "react";

// A page out of sight, or on a device that sleeps, may count late.
const subscribe = makeRecounts((recount) => {
  document.addEventListener("visibilitychange", recount);

  return () => document.removeEventListener("visibilitychange", recount);
});

/** How long a photo of the trash stays, by the clock now; null for one that is not in the trash. */
export const useDaysLeft = (goesAt: number | null): DaysLeft | null => {
  const count = (): number | null => (goesAt === null ? null : wholeDays(goesAt, Date.now()));
  const days = useSyncExternalStore(subscribe, count, count);

  return days === null ? null : daysText(days);
};
