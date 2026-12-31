import type { PictureFile } from "@lar-media/photos-core/tile";
import { cn } from "@lar-media/ui/lib/utils";
import type { LucideIcon } from "lucide-react";

import { useSaving } from "./use-saving";

/** The look of an action drawn as its icon alone, for one that is not a plain button. */
export const ICON_ACTION =
  "flex size-10 shrink-0 cursor-pointer items-center justify-center rounded-pill transition-colors hover:bg-text/12 aria-expanded:bg-text/20";

/**
 * An action drawn as its icon alone, which its name explains to a screen reader and on hover. Holding
 * Enter presses it once.
 *
 * @param pressed - For one that turns something on and off: whether it is on, which fills the icon.
 */
export function IconAction({
  name,
  icon: Icon,
  onPress,
  pressed,
  expanded,
  className,
}: {
  readonly name: string;
  readonly icon: LucideIcon;
  readonly onPress: () => void;
  readonly pressed?: boolean;
  /** For one that opens a panel: whether it is open. */
  readonly expanded?: boolean;
  readonly className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={name}
      aria-pressed={pressed}
      aria-expanded={expanded}
      title={name}
      onClick={onPress}
      onKeyDown={(event) => {
        if (event.repeat && event.key === "Enter") event.preventDefault();
      }}
      className={cn(ICON_ACTION, className)}
    >
      <Icon
        className={cn("size-5.5", pressed === true && "fill-current")}
        strokeWidth={1.75}
        aria-hidden
      />
    </button>
  );
}

/** A link drawn as {@link IconAction}, which saves a file. */
export function IconDownload({
  name,
  icon: Icon,
  file,
}: {
  readonly name: string;
  readonly icon: LucideIcon;
  readonly file: PictureFile;
}) {
  return (
    <a {...useSaving(file)} aria-label={name} title={name} className={ICON_ACTION}>
      <Icon className="size-5.5" strokeWidth={1.75} aria-hidden />
    </a>
  );
}
