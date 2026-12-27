const HEX = /^#(?<digits>[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;

/**
 * `color` with `alpha` (`0` to `1`): `#ffffff` at `0.5` becomes `#ffffff80`. Anything but hex fades
 * to clear.
 */
export const alphaOf = (color: string, alpha: number): string => {
  const digits = HEX.exec(color)?.groups?.digits;

  if (digits === undefined) return "transparent";

  const full =
    digits.length <= 4
      ? digits.slice(0, 3).replaceAll(/./gu, (digit) => `${digit}${digit}`)
      : digits.slice(0, 6);

  const byte = Math.round(Math.min(1, Math.max(0, alpha)) * 255)
    .toString(16)
    .padStart(2, "0");

  return `#${full}${byte}`;
};

/** `color` with zero alpha: `#ffffff` becomes `#ffffff00`. Anything but hex fades to clear. */
export const clearOf = (color: string): string => alphaOf(color, 0);
