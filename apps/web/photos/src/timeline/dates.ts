/**
 * Every date here is a wall-clock time held as UTC (`Tile.takenAt`), so it is written in UTC. It is
 * a Gregorian date in every language, as the months the server counts are, though some languages'
 * usual calendar is another.
 */
const DATES = { calendar: "gregory", timeZone: "UTC" } as const;

const MONTH = new Intl.DateTimeFormat(undefined, { ...DATES, month: "long", year: "numeric" });

const SHORT_MONTH = new Intl.DateTimeFormat(undefined, {
  ...DATES,
  month: "short",
  year: "numeric",
});

const DAY = new Intl.DateTimeFormat(undefined, {
  ...DATES,
  weekday: "short",
  day: "numeric",
  month: "short",
});

const SHORT_DAY = new Intl.DateTimeFormat(undefined, {
  ...DATES,
  day: "numeric",
  month: "short",
});

const MOMENT = new Intl.DateTimeFormat(undefined, {
  ...DATES,
  dateStyle: "full",
  timeStyle: "short",
});

const DAY_MS = 86_400_000;

/** The day a tile was taken, as a count of days, so two tiles of one day compare equal. */
export const dayOf = (takenAt: number): number => Math.floor(takenAt / DAY_MS);

const monthStart = (month: string): Date => new Date(`${month}-01T00:00:00Z`);

/** A month's heading, such as `July 2024`. */
export const monthTitle = (month: string): string => MONTH.format(monthStart(month));

/** A month in the scrubber, such as `Jul 2024`. */
export const shortMonth = (month: string): string => SHORT_MONTH.format(monthStart(month));

/** A month's year, such as `2024`. */
export const yearOf = (month: string): string => month.slice(0, 4);

/** A day's line, such as `Wed, Jul 3`. */
export const dayTitle = (day: number): string => DAY.format(day * DAY_MS);

/** A day's line where there is little room, such as `Jul 3`. */
export const shortDay = (day: number): string => SHORT_DAY.format(day * DAY_MS);

/** The full date and time a tile was taken, for its accessible name. */
export const momentTitle = (takenAt: number): string => MOMENT.format(takenAt);
