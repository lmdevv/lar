import { useRadioLibrary, type useBroadcast } from "@lar-media/player/radio";
import { shortcutOptions, unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useHotkey } from "@tanstack/react-hotkeys";
import { CirclePlusIcon, ListMusicIcon, LoaderCircleIcon, PauseIcon, PlayIcon } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip } from "@/components/ui/tooltip";
import { HOTKEYS } from "@/lib/hotkeys";
import { cn } from "@/lib/utils";

/** Active broadcast snapshot from {@link useBroadcast}. */
export type RadioBroadcast = NonNullable<ReturnType<typeof useBroadcast>>;

interface RadioStatusDisplay {
  readonly label: string;
  readonly detail: string;
  readonly tone: "live" | "paused" | "connecting" | "error";
}

const STATUS_DISPLAY: Readonly<Record<RadioBroadcast["status"], RadioStatusDisplay>> = {
  playing: { label: "Live", detail: "Live broadcast", tone: "live" },
  paused: { label: "Paused", detail: "Live stream paused", tone: "paused" },
  loading: { label: "Connecting…", detail: "Connecting to stream…", tone: "connecting" },
  buffering: { label: "Connecting…", detail: "Connecting to stream…", tone: "connecting" },
  error: { label: "Offline", detail: "Stream unavailable", tone: "error" },
};

/** Maps live radio transport status to readable status copy and visual tone. */
export function radioStatusDisplay(status: RadioBroadcast["status"]): RadioStatusDisplay {
  return STATUS_DISPLAY[status];
}

const DOT_CLASS: Readonly<Record<RadioStatusDisplay["tone"], string>> = {
  live: "bg-accent",
  connecting: "bg-text-muted/80",
  paused: "bg-text-muted/60",
  error: "bg-danger",
};

const BAR_LABEL_CLASS: Readonly<Record<RadioStatusDisplay["tone"], string>> = {
  live: "font-semibold text-accent",
  error: "font-semibold text-danger",
  connecting: "font-medium text-text-muted",
  paused: "font-medium text-text-muted",
};

/** Live broadcast status and preview indicator for the compact player. */
export function RadioStatusBadge({
  status,
  preview,
}: {
  readonly status: RadioBroadcast["status"];
  readonly preview: boolean;
}) {
  const display = radioStatusDisplay(status);

  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <span
        aria-hidden
        className={cn("inline-block size-1.5 shrink-0 rounded-full", DOT_CLASS[display.tone])}
      />
      <span className={BAR_LABEL_CLASS[display.tone]}>{display.label}</span>
      {preview ? (
        <Badge tone="surface" className="hidden py-0.5 sm:inline-flex">
          Preview
        </Badge>
      ) : null}
    </span>
  );
}

/** Shared live transport control: circular Play/Pause (matching the music player) or Retry on error. */
export function RadioTransportControl({
  broadcast,
  surface,
}: {
  readonly broadcast: Pick<RadioBroadcast, "status" | "error" | "toggle">;
  readonly surface: "bar" | "fullscreen";
}) {
  if (broadcast.error !== null) {
    const expanded = surface === "fullscreen";

    return (
      <Tooltip key="retry" label="Retry" shortcut={HOTKEYS["player.toggle"].defaultHotkey}>
        <Button
          variant={expanded ? "solid" : "outline"}
          size={expanded ? "lg" : "sm"}
          className={expanded ? "px-7" : undefined}
          onClick={() => void broadcast.toggle()}
        >
          Retry
        </Button>
      </Tooltip>
    );
  }

  const paused = broadcast.status === "paused";
  const connecting = broadcast.status === "loading" || broadcast.status === "buffering";
  const label = paused ? "Play" : "Pause";
  const iconClassName = surface === "fullscreen" ? "size-7 lg:size-9" : "size-4";

  return (
    <Tooltip label={label} shortcut={HOTKEYS["player.toggle"].defaultHotkey}>
      <button
        type="button"
        aria-label={label}
        onClick={() => void broadcast.toggle()}
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full bg-text text-text-inverse transition-transform outline-none hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring/50",
          surface === "fullscreen"
            ? "size-[clamp(4rem,min(6.65vw,10dvh),6rem)] shadow-glass"
            : "size-10",
        )}
      >
        {connecting ? (
          <LoaderCircleIcon aria-hidden className={cn(iconClassName, "animate-spin")} />
        ) : paused ? (
          <PlayIcon
            aria-hidden
            className={cn(iconClassName, "translate-x-px")}
            fill="currentColor"
            strokeWidth={0}
          />
        ) : (
          <PauseIcon aria-hidden className={iconClassName} fill="currentColor" strokeWidth={0} />
        )}
      </button>
    </Tooltip>
  );
}

/** Saves an active directory preview station into the listener's radio library. */
export function RadioSavePreview({
  surface,
  shortcutActive,
}: {
  readonly surface: "bar" | "fullscreen";
  readonly shortcutActive: boolean;
}) {
  const library = useRadioLibrary();
  const save = () => void library.savePreview();

  useHotkey(
    shortcutActive && library.canManage ? HOTKEYS["radio.save-preview"] : null,
    unlessYielding(save),
    { ...shortcutOptions, enabled: !library.busy, requireReset: true },
  );

  if (!library.canManage) return null;

  const expanded = surface === "fullscreen";

  return (
    <div className={expanded ? "relative" : "flex shrink-0 items-center gap-1.5"}>
      <Tooltip label="Save station" shortcut={HOTKEYS["radio.save-preview"].defaultHotkey}>
        <Button
          variant="icon"
          size={expanded ? "icon-lg" : "icon-sm"}
          aria-label="Save preview"
          pending={library.busy}
          onClick={save}
          className={expanded ? "text-text/85 hover:text-text" : "text-text-muted hover:text-text"}
        >
          <CirclePlusIcon className={expanded ? "size-6 lg:size-7" : "size-4.5"} />
        </Button>
      </Tooltip>
      {library.error !== null ? (
        <p
          role="alert"
          className={cn(
            "text-xs/xs text-danger",
            expanded && "absolute right-0 bottom-full mb-2 w-52 rounded-md bg-bg p-2",
          )}
        >
          {library.error}
        </p>
      ) : null}
    </div>
  );
}

/** Leaves live radio and restores the listener's paused music queue. */
export function RadioReturnToQueue({
  onLeave,
  surface,
}: {
  readonly onLeave: () => void;
  readonly surface: "bar" | "fullscreen";
}) {
  const expanded = surface === "fullscreen";

  return (
    <Tooltip
      label="Return to queue"
      shortcut={HOTKEYS["radio.return-to-queue"].defaultHotkey}
      side={expanded ? "bottom" : "top"}
    >
      <button
        type="button"
        aria-label="Return to queue"
        onClick={onLeave}
        className={cn(
          "shrink-0 rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          expanded
            ? "grid size-11 place-items-center text-text/80 hover:bg-text/10 hover:text-text"
            : "inline-flex h-8 items-center gap-1.5 px-2 font-sans text-sm/xs font-medium text-text-muted hover:bg-surface hover:text-text md:px-3",
        )}
      >
        <ListMusicIcon
          aria-hidden
          className={expanded ? "size-6 lg:size-7" : "size-4.5 shrink-0"}
        />
        {expanded ? null : <span className="hidden md:inline">Return to queue</span>}
      </button>
    </Tooltip>
  );
}
