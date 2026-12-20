import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import { ChevronDownIcon } from "lucide-react";
import { useRef } from "react";

import { Dialog, DialogClose, DialogPopup, DialogPortal } from "@/components/ui/dialog";
import { StationArt } from "@/components/radio/stations";
import { Tooltip } from "@/components/ui/tooltip";
import { HOTKEYS } from "@/lib/hotkeys";
import { cn } from "@/lib/utils";

import { Volume } from "./controls";
import { nowPlayingBackground } from "./now-playing-background";
import { useArtColors } from "@/lib/use-art-colors";
import {
  RadioReturnToQueue,
  RadioSavePreview,
  RadioStatusBadge,
  RadioTransportControl,
  radioStatusDisplay,
  type RadioBroadcast,
} from "./radio-controls";
import { SleepTimerButton } from "./sleep-timer";

const glassButton =
  "flex shrink-0 items-center justify-center rounded-full bg-text/10 text-text transition-colors outline-none hover:bg-text/16 focus-visible:ring-2 focus-visible:ring-ring/50";

/** Full-screen radio presentation using the same focus and shortcut policy as song Now Playing. */
export function RadioNowPlaying({
  broadcast,
  open,
  onClose,
  onLeave,
}: {
  readonly broadcast: RadioBroadcast;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onLeave: () => void;
}) {
  const popup = useRef<HTMLDivElement>(null);

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPortal>
        <DialogPopup
          {...keepsShortcutsProps}
          ref={popup}
          // Focus the view itself so the close button's tooltip does not open and consume Escape.
          initialFocus={popup}
          aria-label="Radio Now Playing"
          className="dark fixed inset-0 z-50 overflow-y-auto bg-dark-bg text-text outline-none data-closed:animate-out data-closed:fade-out-0 data-closed:slide-out-to-bottom-8 data-open:animate-in data-open:fade-in-0 data-open:slide-in-from-bottom-8"
        >
          {open ? (
            <div className="h-full">
              <RadioNowPlayingContent broadcast={broadcast} onLeave={onLeave} />
            </div>
          ) : null}
        </DialogPopup>
      </DialogPortal>
    </Dialog>
  );
}

function RadioNowPlayingContent({
  broadcast,
  onLeave,
}: {
  readonly broadcast: RadioBroadcast;
  readonly onLeave: () => void;
}) {
  const { station, title, error, status } = broadcast;
  const colors = useArtColors(station.artUrl, station.name);
  const background = nowPlayingBackground(colors);
  const statusDisplay = radioStatusDisplay(status);

  return (
    <div
      className="flex min-h-full flex-col justify-between px-6 py-6 md:px-12 md:py-8"
      style={background}
    >
      <header className="grid h-row shrink-0 grid-cols-[1fr_auto_1fr] items-center gap-3">
        <div className="flex items-center justify-start">
          <Tooltip
            label="Exit full screen"
            shortcut={HOTKEYS["now-playing.toggle"].defaultHotkey}
            side="bottom"
          >
            <DialogClose aria-label="Exit full screen" className={cn(glassButton, "size-10")}>
              <ChevronDownIcon className="size-5" />
            </DialogClose>
          </Tooltip>
        </div>

        <div className="flex items-center justify-center">
          <RadioStatusBadge status={status} preview={station.preview} surface="fullscreen" />
        </div>

        <div className="flex items-center justify-end">
          <RadioReturnToQueue onLeave={onLeave} surface="fullscreen" />
        </div>
      </header>

      <div className="flex min-h-0 grow flex-col items-center justify-center gap-7 py-6 md:gap-8 md:py-10">
        <StationArt
          name={station.name}
          artUrl={station.artUrl}
          covers
          className="w-[min(340px,42dvh,80vw)] rounded-xl shadow-now-playing-art ring-1 ring-white/10 md:w-[min(400px,44dvh)]"
        />

        <div
          aria-live="polite"
          className="flex w-full max-w-2xl flex-col items-center gap-2 text-center"
        >
          <h2 className="line-clamp-2 max-w-full wrap-anywhere font-sans text-xl/xl font-heavy tracking-tight text-text md:text-2xl/2xl">
            {title ?? station.name}
          </h2>
          {title !== null ? (
            <p className="max-w-full truncate font-sans text-md/md font-medium text-text-muted md:text-lg/lg">
              {station.name}
            </p>
          ) : error === null ? (
            <p className="max-w-full truncate font-sans text-md/md text-text-muted">
              {statusDisplay.detail}
            </p>
          ) : null}
          {error !== null ? (
            <p
              role="alert"
              className="mt-2 max-w-lg rounded-lg border border-danger/30 bg-danger/15 px-4 py-2 font-sans text-sm/base text-text"
            >
              {error}
            </p>
          ) : null}
        </div>
      </div>

      <footer className="flex w-full max-w-xl shrink-0 flex-col items-center gap-5 self-center pb-2">
        <div className="flex items-center justify-center">
          <RadioTransportControl broadcast={broadcast} surface="fullscreen" />
        </div>

        <div className="flex flex-wrap items-center justify-center gap-4 md:gap-6">
          {station.preview ? <RadioSavePreview key={station.id} surface="fullscreen" /> : null}
          <SleepTimerButton live />
          <Volume sliderClassName="w-28 sm:w-32" fillClassName="bg-text" />
        </div>
      </footer>
    </div>
  );
}
