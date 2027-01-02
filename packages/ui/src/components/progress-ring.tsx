import { cn } from "@lar-media/ui/lib/utils";

const BOX = 72;

const RADIUS = 30;

const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * A circular progress ring: a faint full circle and an arc from the top, clockwise. It shows
 * for buffering and a guest catching up to a Watch Together session.
 *
 * @param value - Fraction done, from 0 to 1.
 */
export function ProgressRing({
  value,
  label,
  className,
}: {
  readonly value: number;
  /** Accessible status text. */
  readonly label: string;
  readonly className?: string;
}) {
  const fraction = Math.min(1, Math.max(0, value));

  return (
    <span
      data-slot="progress-ring"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(fraction * 100)}
      className={cn("relative inline-flex size-18 shrink-0 items-center justify-center", className)}
    >
      <svg
        viewBox={`0 0 ${String(BOX)} ${String(BOX)}`}
        fill="none"
        className="absolute inset-0 size-full"
      >
        <circle
          cx={BOX / 2}
          cy={BOX / 2}
          r={RADIUS}
          className="stroke-current opacity-18"
          strokeWidth={4}
        />
        <circle
          cx={BOX / 2}
          cy={BOX / 2}
          r={RADIUS}
          transform={`rotate(-90 ${String(BOX / 2)} ${String(BOX / 2)})`}
          className="stroke-accent"
          strokeWidth={4}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - fraction)}
        />
      </svg>
    </span>
  );
}
