/** A number of photos in words, such as `1 photo` or `1,200 photos`. */
export const countText = (count: number): string =>
  count === 1 ? "1 photo" : `${count.toLocaleString()} photos`;
