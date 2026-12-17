import { cn } from "@lar-media/ui/lib/utils";
import type { ComponentProps } from "react";

/**
 * A pill filter toggle such as `All` or `Sci-fi`. `selected` fills it white on dark (black on
 * light) and sets `aria-pressed`.
 */
export function Chip({
  selected = false,
  className,
  type = "button",
  ...props
}: ComponentProps<"button"> & { readonly selected?: boolean }) {
  return (
    <button
      data-slot="chip"
      type={type}
      aria-pressed={selected}
      className={cn(
        "inline-flex h-8 shrink-0 cursor-pointer items-center rounded-pill px-3.5 font-sans text-label/4 transition-colors",
        selected
          ? "bg-text font-semibold text-bg"
          : "bg-surface-raised font-medium text-text hover:bg-text/15",
        className,
      )}
      {...props}
    />
  );
}
