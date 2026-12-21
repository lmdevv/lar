import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@lar-media/ui/components/dropdown-menu";
import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import type { TrackOption } from "@lar-media/ui/components/track-popover";
import type { ReactElement } from "react";

const ITEM_CLASS = "rounded-bar py-2 pr-8 pl-2 text-body/label text-text focus:bg-text/8";

/** Keep the menu inside the full-screen player and leave playback shortcuts active. */
export function PlaybackMenu({
  label,
  className,
  side,
  trigger,
  container,
  open,
  onOpenChange,
  options,
  value,
  onSelect,
}: {
  readonly label: string;
  readonly className: string;
  readonly side: "top" | "bottom";
  readonly trigger: ReactElement;
  readonly container?: HTMLElement | null | undefined;
  readonly open?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  readonly options: ReadonlyArray<TrackOption>;
  readonly value: string;
  readonly onSelect: (choice: string) => void;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent
        {...keepsShortcutsProps}
        container={container}
        side={side}
        align="end"
        sideOffset={12}
        aria-label={label}
        className={className}
      >
        <span className="flex justify-between px-2 pt-2 pb-2.5 font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase">
          {label}
        </span>
        <DropdownMenuRadioGroup value={value} onValueChange={onSelect}>
          {options.map((option) => (
            <DropdownMenuRadioItem
              key={option.id}
              value={option.id}
              closeOnClick
              className={ITEM_CLASS}
            >
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
