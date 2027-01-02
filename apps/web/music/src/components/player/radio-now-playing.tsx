import { keepsShortcutsProps } from "@lar-media/ui/lib/focus-policy";
import { AudioLinesIcon, ChevronDownIcon, CircleCheckIcon } from "lucide-react";
import { useRef } from "react";

import { Dialog, DialogClose, DialogPopup, DialogPortal } from "@/components/ui/dialog";
import { StationArt } from "@/components/radio/stations";
import { Tooltip } from "@/components/ui/tooltip";
import { HOTKEYS } from "@/lib/hotkeys";

import { Volume } from "./controls";
import { nowPlayingBackground } from "./now-playing-background";
import { useArtColors } from "@/lib/use-art-colors";
import {
  RADIO_STATUS_DISPLAY,
  RadioReturnToQueue,
  RadioSavePreview,
  RadioTransportControl,
  type RadioBroadcast,
} from "./radio-controls";
import { SleepTimerButton } from "./sleep-timer";

/** Full-screen radio presentation using the same focus and shortcut policy as song Now Playing. */
export function RadioNowPlaying({
  broadcast,
  open,
  onClose,
  onLeave,
  onToggleMute,
}: {
  readonly broadcast: RadioBroadcast;
  readonly open: boolean;
  readonly onClose: () => void;
  readonly onLeave: () => void;
  readonly onToggleMute: () => void;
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
          onKeyDown={(event) => {
            // Let the global volume shortcuts receive arrows that Base UI stops at the dialog.
            if (event.key === "ArrowUp" || event.key === "ArrowDown") event.preventBaseUIHandler();
          }}
          className="dark fixed inset-0 z-50 overflow-y-auto bg-dark-bg text-text outline-none data-closed:animate-out data-closed:fade-out-0 data-closed:slide-out-to-bottom-8 data-open:animate-in data-open:fade-in-0 data-open:slide-in-from-bottom-8"
        >
          {open ? (
            <div className="h-full">
              <RadioNowPlayingContent
                broadcast={broadcast}
                onLeave={onLeave}
                onToggleMute={onToggleMute}
              />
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
  onToggleMute,
}: {
  readonly broadcast: RadioBroadcast;
  readonly onLeave: () => void;
  readonly onToggleMute: () => void;
}) {
  const { station, title, error, status } = broadcast;
  const colors = useArtColors(station.artUrl, station.name);
  const background = nowPlayingBackground(colors);
  const display = RADIO_STATUS_DISPLAY[status];

  return (
    <div
      className="relative flex min-h-full flex-col items-center justify-center px-4 pt-14 pb-8 text-center sm:px-[4vw] sm:py-[4dvh]"
      style={background}
    >
      <div className="absolute top-3 left-3 sm:top-[4dvh] sm:left-[3.5vw]">
        <Tooltip
          label="Exit full screen"
          shortcut={HOTKEYS["now-playing.toggle"].defaultHotkey}
          side="bottom"
        >
          <DialogClose
            aria-label="Exit full screen"
            className="grid size-11 place-items-center rounded-full text-text/80 outline-none hover:bg-text/10 hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronDownIcon className="size-7 lg:size-9" />
          </DialogClose>
        </Tooltip>
      </div>

      <div className="absolute top-3 right-3 sm:top-[4dvh] sm:right-[3.5vw]">
        <RadioReturnToQueue onLeave={onLeave} surface="fullscreen" />
      </div>

      <StationArt
        name={station.name}
        artUrl={station.artUrl}
        covers
        className="w-[min(72vw,43dvh)] rounded-xl shadow-now-playing-art ring-1 ring-white/10 sm:w-[min(48dvh,42vw,34rem)]"
      />

      <div
        aria-live="polite"
        className="mt-[3.5dvh] flex w-full max-w-4xl flex-col items-center gap-[1dvh]"
      >
        <h2 className="line-clamp-2 max-w-full font-sans text-[clamp(1.75rem,min(4vw,6.25dvh),4rem)] leading-[1.13] font-bold tracking-display wrap-anywhere text-text">
          {title ?? station.name}
        </h2>
        <p className="flex max-w-full items-center justify-center gap-2 font-sans text-[clamp(1rem,min(2vw,3.1dvh),2rem)] font-medium text-text/80">
          {status === "playing" ? (
            <>
              <AudioLinesIcon
                aria-hidden
                className="size-[1em] shrink-0 text-[color-mix(in_oklab,var(--color-accent)_45%,white)]"
              />
              {title !== null ? <span className="sr-only">Live</span> : null}
            </>
          ) : null}
          {title !== null ? <span className="truncate">{station.name}</span> : null}
          {title === null ? (
            display.detail
          ) : status !== "playing" ? (
            <span className="shrink-0">· {display.label}</span>
          ) : null}
          {station.preview ? <span className="sr-only">Preview</span> : null}
        </p>
        {error !== null ? (
          <p
            role="alert"
            className="max-w-lg rounded-lg border border-danger/30 bg-danger/15 px-4 py-2 font-sans text-sm/base text-text"
          >
            {error}
          </p>
        ) : null}
      </div>

      <footer className="mt-[5dvh] grid justify-items-center gap-y-[2dvh]">
        <div className="grid grid-cols-[1fr_auto_1fr] items-center justify-items-center gap-[clamp(0.875rem,3vw,3rem)]">
          <SleepTimerButton live fullscreen shortcutActive />
          <RadioTransportControl broadcast={broadcast} surface="fullscreen" />
          <div className="grid size-11 place-items-center">
            {station.preview ? (
              <RadioSavePreview key={station.id} surface="fullscreen" shortcutActive />
            ) : (
              <Tooltip label="Station saved">
                <span className="grid size-11 place-items-center">
                  <CircleCheckIcon
                    aria-label="Station saved"
                    role="img"
                    className="size-6 text-accent lg:size-7"
                  />
                </span>
              </Tooltip>
            )}
          </div>
        </div>
        <div role="group" aria-label="Radio volume">
          <Volume
            className="gap-3 text-text/85 [&_svg]:size-6 lg:[&_svg]:size-7"
            sliderClassName="w-36 lg:w-44"
            thumbClassName="bg-text opacity-100"
            radioMute={onToggleMute}
          />
        </div>
      </footer>
    </div>
  );
}
