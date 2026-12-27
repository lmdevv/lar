/** Each decimal unit with the most decimals a size in it is written with. */
const UNITS = [
  ["B", 0],
  ["KB", 0],
  ["MB", 0],
  ["GB", 1],
  ["TB", 2],
  ["PB", 2],
] as const;

const STEP = 1000;

/**
 * A size in bytes as people read it, in decimal units: `182 MB`, `4.1 GB`, `50 GB`, or `1.25 TB`. The
 * core and the clients write the size of a person's photos alike.
 */
export const sizeText = (bytes: number): string => {
  let text = "";

  for (const [step, [unit, digits]] of UNITS.entries()) {
    const value = Number((Math.max(0, bytes) / STEP ** step).toFixed(digits));

    text = `${String(value)} ${unit}`;

    if (value < STEP) break;
  }

  return text;
};

/** The room a person's photos take: `12.3 GB`, or `12.3 GB of 50 GB` where a limit is set. */
export const roomText = ({
  usedBytes,
  limitBytes,
}: {
  readonly usedBytes: number;
  readonly limitBytes: number | null;
}): string =>
  limitBytes === null ? sizeText(usedBytes) : `${sizeText(usedBytes)} of ${sizeText(limitBytes)}`;
