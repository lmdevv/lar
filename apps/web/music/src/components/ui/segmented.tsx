import { cn } from "@/lib/utils";
import { useId } from "react";

/** One choice in a {@link Segmented} control. */
export interface SegmentedOption<Value extends string> {
  readonly value: Value;
  readonly label: string;
}

/**
 * The segmented control (Appearance, Jobs filter): a surface track with the chosen option
 * lifted onto the background. Each option is a native radio button, so the group takes one Tab
 * stop and the arrow keys change the choice.
 */
export function Segmented<Value extends string>({
  value,
  options,
  onChange,
  label,
  className,
  variant = "pill",
}: {
  readonly value: Value;
  readonly options: ReadonlyArray<SegmentedOption<Value>>;
  readonly onChange: (value: Value) => void;
  readonly label: string;
  readonly className?: string;
  readonly variant?: "pill" | "underline";
}) {
  const name = useId();
  const underline = variant === "underline";

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={cn(
        "flex",
        underline ? "min-w-0 gap-3 overflow-x-auto sm:gap-6" : "rounded-full bg-surface p-0.75",
        className,
      )}
    >
      {options.map((option) => {
        const selected = option.value === value;

        return (
          <label
            key={option.value}
            className={cn(
              "relative flex cursor-pointer items-center font-sans whitespace-nowrap transition-colors",
              underline
                ? "h-11 text-sm/xs sm:text-base/sm"
                : "h-7.5 rounded-full px-3.5 text-sm/xs",

              selected
                ? cn(
                    "font-semibold text-text",
                    underline
                      ? "after:absolute after:inset-x-0 after:bottom-0 after:h-0.5 after:bg-accent"
                      : "bg-bg shadow-segment",
                  )
                : "font-medium text-text-muted hover:text-text",
            )}
          >
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={selected}
              onChange={() => onChange(option.value)}
              className={cn(
                "absolute inset-0 cursor-pointer appearance-none outline-none focus-visible:ring-ring/50",
                underline
                  ? "rounded-sm focus-visible:inset-ring-2 focus-visible:inset-ring-ring"
                  : "rounded-full focus-visible:ring-2",
              )}
            />
            {option.label}
          </label>
        );
      })}
    </div>
  );
}
