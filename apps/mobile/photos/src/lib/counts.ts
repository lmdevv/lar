/** `count` things by name, such as `1 photo` or `1,204 photos`. */
export const countOf = (count: number, one: string, many: string): string =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;

/** How many photos the months of a timeline hold together. */
export const photosIn = (months: ReadonlyArray<{ readonly count: number }>): number =>
  months.reduce((sum, { count }) => sum + count, 0);
