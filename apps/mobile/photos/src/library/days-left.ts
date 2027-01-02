import { daysText, makeRecounts, wholeDays } from "@lar-media/photos-core/days-left";
import type { DaysLeft } from "@lar-media/photos-core/days-left";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

const subscribe = makeRecounts((recount) => {
  const watch = AppState.addEventListener("change", recount);

  return () => watch.remove();
});

/** How long a photo of the trash stays, by the clock now; null for one that is not in the trash. */
export const useDaysLeft = (goesAt: number | null): DaysLeft | null => {
  const days = useSyncExternalStore(subscribe, () =>
    goesAt === null ? null : wholeDays(goesAt, Date.now()),
  );

  return days === null ? null : daysText(days);
};
