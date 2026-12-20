/**
 * The player's startup quality menu, rendered over the player controls so it stays visible in
 * full screen and keeps global playback shortcuts active while open.
 */
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@lar-media/ui/components/dropdown-menu";
import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import type { ReactElement } from "react";

import type { QUALITY_OPTIONS, QualityChoice } from "@/playback/quality";
import { parseQualityChoice } from "@/playback/quality";

const QUALITY_LABEL = "Quality";

const ITEM_CLASS = "rounded-bar py-2 pr-8 pl-2 text-body/label text-text focus:bg-text/8";

/**
 * The quality menu anchored to its trigger button. Choosing a quality applies it immediately and
 * closes the menu.
 *
 * @param container - Where it renders; pass the full-screen element so it stays visible there.
 * @param open - Whether the menu is open.
 * @param onOpenChange - Updates open state when the viewer opens or dismisses the menu.
 * @param options - The quality choices in display order.
 * @param value - The currently selected quality choice.
 * @param onSelect - Applies the chosen quality.
 */
export function QualityMenu({
  trigger,
  container,
  open,
  onOpenChange,
  options,
  value,
  onSelect,
}: {
  readonly trigger: ReactElement;
  readonly container?: HTMLElement | null | undefined;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly options: typeof QUALITY_OPTIONS;
  readonly value: QualityChoice;
  readonly onSelect: (choice: QualityChoice) => void;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuTrigger render={trigger} />
      <DropdownMenuContent
        {...keepsShortcutsProps}
        container={container}
        side="bottom"
        align="end"
        sideOffset={12}
        aria-label={QUALITY_LABEL}
        className="w-52 p-3"
      >
        <span className="flex justify-between px-2 pt-2 pb-2.5 font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase">
          {QUALITY_LABEL}
        </span>
        <DropdownMenuRadioGroup
          value={value}
          onValueChange={(next: string) => {
            const parsed = parseQualityChoice(next);

            if (parsed !== undefined) onSelect(parsed);
          }}
        >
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
