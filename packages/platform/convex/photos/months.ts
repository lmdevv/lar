const YEAR_AND_MONTH = "2024-07".length;

/** The month `takenAt` falls in, such as `2024-07`. */
export const monthOf = (takenAt: number): string =>
  new Date(takenAt).toISOString().slice(0, YEAR_AND_MONTH);

/** The dates of one month: from `from`, and before `to`. */
export interface MonthRange {
  readonly from: number;
  readonly to: number;
}

const MONTH = /^(?<year>\d{4})-(?<month>0[1-9]|1[0-2])$/u;

/** The dates of a month named as `monthOf` names it, or null for any other text. */
export const monthRange = (text: string): MonthRange | null => {
  const named = MONTH.exec(text)?.groups;

  if (named === undefined) return null;

  const year = Number(named["year"]);
  const month = Number(named["month"]);

  // `Date.UTC` reads a year below 100 as one of the 1900s; no photo is that old.
  return year < 100 ? null : { from: Date.UTC(year, month - 1, 1), to: Date.UTC(year, month, 1) };
};
