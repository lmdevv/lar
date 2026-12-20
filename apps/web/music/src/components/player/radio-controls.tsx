import { useRadioLibrary, type useBroadcast } from "@lar-media/player/radio";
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

/** Live broadcast status indicator shared between the bottom bar and fullscreen header. */
export function RadioStatusBadge({
  status,
  preview,
  surface,
}: {
  readonly status: RadioBroadcast["status"];
  readonly preview: boolean;
  readonly surface: "bar" | "fullscreen";
}) {
  const display = radioStatusDisplay(status);

  if (surface === "fullscreen") {
    return (
      <div className="inline-flex items-center gap-2 rounded-full bg-text/10 px-3.5 py-1.5 backdrop-blur-sm">
        <span aria-hidden className="relative flex size-2 items-center justify-center">
          {display.tone === "live" ? (
            <span className="absolute inline-flex size-full motion-safe:animate-ping rounded-full bg-accent/65" />
          ) : null}
          <span
            className={cn("relative inline-flex size-2 rounded-full", DOT_CLASS[display.tone])}
          />
        </span>
        <span className="font-mono text-xs/xs font-medium tracking-mono text-text uppercase">
          {display.label}
        </span>
        {preview ? (
          <>
            <span aria-hidden className="text-text/30">
              ·
            </span>
            <span className="font-mono text-xs/xs font-medium tracking-mono text-text-muted uppercase">
              Preview
            </span>
          </>
        ) : null}
      </div>
    );
  }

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
    return surface === "fullscreen" ? (
      <Button variant="solid" size="lg" className="px-7" onClick={() => void broadcast.toggle()}>
        Retry
      </Button>
    ) : (
      <div className="flex items-center justify-center">
        <Button variant="outline" size="sm" onClick={() => void broadcast.toggle()}>
          Retry
        </Button>
      </div>
    );
  }

  const paused = broadcast.status === "paused";
  const connecting = broadcast.status === "loading" || broadcast.status === "buffering";
  const label = paused ? "Play" : "Pause";
  const iconClassName = surface === "fullscreen" ? "size-6" : "size-4";

  return (
    <Tooltip label={label} shortcut={HOTKEYS["player.toggle"].defaultHotkey}>
      <button
        type="button"
        aria-label={label}
        onClick={() => void broadcast.toggle()}
        className={cn(
          "flex shrink-0 items-center justify-center rounded-full bg-text text-text-inverse transition-transform outline-none hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring/50",
          surface === "fullscreen" ? "size-15 shadow-glass" : "size-10",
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
export function RadioSavePreview({ surface }: { readonly surface: "bar" | "fullscreen" }) {
  const library = useRadioLibrary();

  if (!library.canManage) return null;

  if (surface === "fullscreen") {
    return (
      <div className="flex flex-col items-center gap-1.5">
        <button
          type="button"
          aria-label="Save preview"
          aria-busy={library.busy || undefined}
          disabled={library.busy}
          onClick={() => void library.savePreview()}
          className="inline-flex h-10 shrink-0 items-center gap-2 rounded-full bg-text/10 px-4 font-sans text-sm/xs font-semibold text-text transition-colors outline-none hover:bg-text/16 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-(--opacity-disabled)"
        >
          <CirclePlusIcon aria-hidden className="size-4" />
          <span>{library.busy ? "Saving…" : "Save preview"}</span>
        </button>
        {library.error !== null ? (
          <p role="alert" className="text-xs/xs text-danger">
            {library.error}
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <Tooltip label="Save station">
        <Button
          variant="icon"
          size="icon-sm"
          aria-label="Save preview"
          pending={library.busy}
          onClick={() => void library.savePreview()}
          className="text-text-muted hover:text-text"
        >
          <CirclePlusIcon className="size-4.5" />
        </Button>
      </Tooltip>
      {library.error !== null ? (
        <p role="alert" className="text-xs/xs text-danger">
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
  if (surface === "fullscreen") {
    return (
      <Tooltip label="Return to queue" side="bottom">
        <button
          type="button"
          aria-label="Return to queue"
          onClick={onLeave}
          className="inline-flex h-10 shrink-0 items-center gap-2 rounded-full bg-text/10 px-3 font-sans text-sm/xs font-medium text-text transition-colors outline-none hover:bg-text/16 focus-visible:ring-2 focus-visible:ring-ring/50 sm:px-4"
        >
          <ListMusicIcon aria-hidden className="size-4 shrink-0" />
          <span className="hidden sm:inline">Return to queue</span>
        </button>
      </Tooltip>
    );
  }

  return (
    <Tooltip label="Return to queue">
      <button
        type="button"
        aria-label="Return to queue"
        onClick={onLeave}
        className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2 font-sans text-sm/xs font-medium text-text-muted transition-colors outline-none hover:bg-surface hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50 md:px-3"
      >
        <ListMusicIcon aria-hidden className="size-4.5 shrink-0" />
        <span className="hidden md:inline">Return to queue</span>
      </button>
    </Tooltip>
  );
}
