/** `count` things by name, such as `1 photo` or `1,204 photos`. */
export const countOf = (count: number, one: string, many: string): string =>
  `${count.toLocaleString()} ${count === 1 ? one : many}`;
