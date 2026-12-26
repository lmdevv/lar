/**
 * How a scan reads what the core knows of a large library: by ranges of its paths, side by side,
 * since each page of one long listing costs more than the last.
 */

/** Files one range holds, about a page of what the core answers. */
export const KNOWN_RANGE = 800;

/** Ranges read at once. */
export const KNOWN_CONCURRENCY = 4;

/** A library's paths from `from` up to, not including, `to`; open where absent. */
export interface PathRange {
  readonly from?: string | undefined;
  readonly to?: string | undefined;
}

/** A range's bounds as a `known` call takes them: each only where the range has it. */
export interface PathBounds {
  readonly from?: string;
  readonly to?: string;
}

/** A range's bounds, without the ends it is open at. */
export const boundsOf = ({ from, to }: PathRange): PathBounds => {
  if (from === undefined) return to === undefined ? {} : { to };

  return to === undefined ? { from } : { from, to };
};

const codePointRank = (unit: number): number =>
  unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit;

/**
 * Orders text by code point, as Convex orders index keys, rather than by UTF-16 unit as `<` and
 * `Array.prototype.sort` do: the two disagree when one string has a character beyond U+FFFF where
 * the other has one from U+E000 to U+FFFF.
 */
const compareText = (left: string, right: string): number => {
  const length = Math.min(left.length, right.length);

  for (let position = 0; position < length; position += 1) {
    const leftUnit = left.charCodeAt(position);
    const rightUnit = right.charCodeAt(position);

    if (leftUnit !== rightUnit) return codePointRank(leftUnit) - codePointRank(rightUnit);
  }

  return left.length - right.length;
};

/**
 * Splits a library's paths into ranges holding about `size` of `paths` each, in the code point
 * order the core keeps them in. The first range is open below and the last open above, so every
 * path the core knows, found on disk or not, falls in exactly one range.
 */
export const pathRanges = (
  paths: ReadonlyArray<string>,
  size: number,
): ReadonlyArray<PathRange> => {
  const sorted = paths.toSorted(compareText);
  const bounds = sorted.filter((_, index) => index > 0 && index % size === 0);

  return [undefined, ...bounds].map((from, index) => ({ from, to: bounds[index] }));
};
