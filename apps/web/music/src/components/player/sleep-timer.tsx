import { SLEEP_MAX_HOURS, SLEEP_PRESET_MINUTES } from "@lar-media/contracts/sleep-timer";
import { useSleepTimer } from "@lar-media/player/sleep";
import { shortcutOptions, unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useHotkey } from "@tanstack/react-hotkeys";
import { MoonIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip } from "@/components/ui/tooltip";
import { toastFailure } from "@/lib/action";
import { HOTKEYS } from "@/lib/hotkeys";
import { cn } from "@/lib/utils";

const maximum = SLEEP_MAX_HOURS * 60 + 59;

/** The listener's timer, also available when another device plays the queue. */
export function SleepTimerButton({
  live = false,
  fullscreen = false,
  shortcutActive = false,
  variant = "icon",
}: {
  readonly live?: boolean;
  readonly fullscreen?: boolean;
  readonly shortcutActive?: boolean;
  readonly variant?: "icon" | "pill";
}) {
  const timer = useSleepTimer();
  const [open, setOpen] = useState(false);

  useHotkey(
    live && shortcutActive ? HOTKEYS["radio.sleep"] : null,
    unlessYielding(() => setOpen(true)),
    { ...shortcutOptions, requireReset: true },
  );

  const choose = (action: Promise<unknown>) => {
    setOpen(false);
    action.catch(toastFailure);
  };

  const active = timer.label !== null;
  const tooltipLabel = timer.label === null ? "Sleep timer" : `Sleep timer · ${timer.label}`;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip
        label={tooltipLabel}
        disabled={open}
        shortcut={live ? HOTKEYS["radio.sleep"].defaultHotkey : undefined}
      >
        <PopoverTrigger
          aria-label="Sleep timer"
          aria-pressed={active}
          className={cn(
            "rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
            variant === "pill"
              ? cn(
                  "flex h-9 min-w-9 shrink-0 items-center justify-center text-text/85 hover:bg-text/12 hover:text-text data-popup-open:bg-text/16 data-popup-open:text-text",
                  active &&
                    "gap-1.5 bg-accent/18 px-3 text-accent hover:bg-accent/24 hover:text-accent data-popup-open:bg-accent/24 data-popup-open:text-accent",
                )
              : cn(
                  "data-popup-open:text-accent",
                  fullscreen &&
                    "grid size-11 place-items-center text-text/85 hover:bg-text/10 hover:text-text",
                  active && "text-accent",
                ),
          )}
        >
          <MoonIcon
            className={fullscreen ? "size-6 lg:size-7" : variant === "pill" ? "size-4.5" : "size-5"}
            fill={active ? "currentColor" : "none"}
          />
          {variant === "pill" && timer.label !== null ? (
            <span className="font-mono text-xs/xs font-semibold tabular-nums">{timer.label}</span>
          ) : null}
        </PopoverTrigger>
      </Tooltip>
      <PopoverContent
        aria-label="Sleep timer"
        className={cn(
          "max-h-(--available-height) w-72 max-w-[calc(100vw-2rem)] gap-3 overflow-auto p-4",
          (fullscreen || variant === "pill") && "dark",
        )}
      >
        <div className="flex items-center justify-between">
          <span className="font-sans text-md/base font-semibold">Sleep timer</span>
          <span className="text-sm/xs tabular-nums text-accent">{timer.label ?? "Off"}</span>
        </div>
        <div className="grid grid-cols-2 gap-2">
          {SLEEP_PRESET_MINUTES.map((minutes) => (
            <Button
              key={minutes}
              size="sm"
              variant="secondary"
              onClick={() => choose(timer.set(minutes))}
            >
              {minutes} minutes
            </Button>
          ))}
        </div>
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            choose(timer.set(Number(new FormData(event.currentTarget).get("minutes"))));
          }}
        >
          <input
            aria-label="Custom minutes"
            placeholder="Custom minutes"
            className="h-9 min-w-0 grow rounded-lg border border-border px-3 text-base/sm focus-visible:outline-accent"
            type="number"
            name="minutes"
            min={1}
            max={maximum}
            required
          />
          <Button type="submit" size="sm">
            Set
          </Button>
        </form>
        <div className="flex flex-col border-t border-border pt-2 empty:hidden">
          {live ? null : (
            <>
              <Button
                size="sm"
                variant="ghost"
                className="justify-start"
                onClick={() => choose(timer.set("song"))}
              >
                End of song
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="justify-start"
                onClick={() => choose(timer.set("album"))}
              >
                End of album
              </Button>
            </>
          )}
          {timer.label === null ? null : (
            <Button
              size="sm"
              variant="ghost"
              className="justify-start text-danger"
              onClick={() => choose(timer.cancel())}
            >
              Cancel timer
            </Button>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
