import { encode } from "uqr";

/** A QR code as squares to draw: one unit per module, the quiet zone included. */
export interface QrSquares {
  /** Modules on a side, the quiet zone included. */
  readonly size: number;
  /** An SVG path with a 1×1 square at each dark module. */
  readonly path: string;
}

/**
 * `value` as a QR code, encoded with `uqr` (MIT) at medium error correction with a two-module quiet
 * zone, which a camera reads off a screen.
 */
export const qrSquares = (value: string): QrSquares => {
  const qr = encode(value, { ecc: "M", border: 2 });

  const squares = qr.data.flatMap((row, y) =>
    row.flatMap((dark, x) => (dark ? [`M${String(x)} ${String(y)}h1v1h-1z`] : [])),
  );

  return { size: qr.size, path: squares.join("") };
};
