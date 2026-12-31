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
