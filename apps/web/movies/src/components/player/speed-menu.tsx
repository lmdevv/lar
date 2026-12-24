/**
 * The player's playback speed menu (`0.5×–2×`), rendered over the player controls so it stays
 * visible in full screen and keeps global playback shortcuts active while open.
 */
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@lar-media/ui/components/dropdown-menu";
import { KeyHint } from "@lar-media/ui/components/key-hint";
import type { KeyHintSpec } from "@lar-media/ui/components/key-hint";
import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import { useState } from "react";
import type { ReactElement } from "react";

import { PLAYBACK_SPEEDS, formatSpeed, parsePlaybackSpeed } from "@/playback/speed";
import type { PlaybackSpeed } from "@/playback/speed";

const SPEED_LABEL = "Playback speed";

const ITEM_CLASS = "rounded-bar py-2 pr-8 pl-2 text-body/label text-text focus:bg-text/8";

/**
 * The playback speed menu above its trigger button. Choosing a speed applies it immediately and
 * closes the menu.
 *
 * @param container - Where it renders; pass the full-screen element so it stays visible there.
 * @param hint - Optional shortcut tooltip shown on the trigger while the menu is closed.
 * @param rate - The current playback speed multiplier.
 * @param onSelect - Applies the chosen playback speed.
 */
export function SpeedMenu({
  trigger,
  container,
  open,
  onOpenChange,
  hint,
  rate,
  onSelect,
}: {
  readonly trigger: ReactElement;
  readonly container?: HTMLElement | null | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly hint?: KeyHintSpec | undefined;
  readonly rate: number;
  readonly onSelect: (speed: PlaybackSpeed) => void;
}) {
  const [internalOpen, setInternalOpen] = useState(false);
  const isOpen = open ?? internalOpen;

  const changeOpen = (next: boolean): void => {
    if (open === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };

  const menuTrigger = <DropdownMenuTrigger render={trigger} />;

  return (
    <DropdownMenu open={isOpen} onOpenChange={changeOpen}>
      {hint === undefined ? (
        menuTrigger
      ) : (
        <KeyHint {...hint} container={container} disabled={isOpen}>
          {menuTrigger}
        </KeyHint>
      )}
      <DropdownMenuContent
        {...keepsShortcutsProps}
        container={container}
        side="top"
        align="end"
        sideOffset={12}
        aria-label={SPEED_LABEL}
        className="w-48 p-3"
      >
        <span className="flex justify-between px-2 pt-2 pb-2.5 font-sans text-caption/caption font-medium tracking-caps text-text-muted uppercase">
          {SPEED_LABEL}
        </span>
        <DropdownMenuRadioGroup
          value={String(rate)}
          onValueChange={(next: string) => {
            const parsed = parsePlaybackSpeed(next);

            if (parsed !== undefined) onSelect(parsed);
          }}
        >
          {PLAYBACK_SPEEDS.map((speed) => (
            <DropdownMenuRadioItem
              key={speed}
              value={String(speed)}
              closeOnClick
              className={ITEM_CLASS}
            >
              <span className="tabular-nums">{formatSpeed(speed)}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
