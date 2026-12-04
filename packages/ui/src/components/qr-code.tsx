import { cn } from "@lar-media/ui/lib/utils";
import { useMemo } from "react";
import { encode } from "uqr";

/**
 * A QR code for `value`, drawn as SVG: black squares on white in either theme, since some phone
 * cameras read no light-on-dark code. Encoded with `uqr` (MIT), with medium error correction and
 * a two-square margin so a camera reads it off a screen.
 */
export function QrCode({
  value,
  label,
  className,
}: {
  readonly value: string;
  readonly label: string;
  readonly className?: string;
}) {
  const { size, cells } = useMemo(() => {
    const qr = encode(value, { ecc: "M", border: 2 });

    const dark = qr.data.flatMap((row, y) =>
      row.flatMap((on, x) => (on ? [`M${x} ${y}h1v1h-1z`] : [])),
    );

    return { size: qr.size, cells: dark.join("") };
  }, [value]);

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${size} ${size}`}
      className={cn("bg-white text-black [shape-rendering:crispEdges]", className)}
    >
      <path d={cells} fill="currentColor" />
    </svg>
  );
}
