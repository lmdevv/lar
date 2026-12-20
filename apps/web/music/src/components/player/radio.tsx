import { RadioTransport, useBroadcast, useRadioSession } from "@lar-media/player/radio";
import { PlayerProvider, usePlayer } from "@lar-media/player/react";
import { shortcutOptions, unlessYielding } from "@lar-media/ui/lib/focus-policy";
import { useHotkey } from "@tanstack/react-hotkeys";
import { Maximize2Icon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { StationArt } from "@/components/radio/stations";
import { Tooltip } from "@/components/ui/tooltip";
import { MEDIA_BASE_URL } from "@/env";
import { HOTKEYS } from "@/lib/hotkeys";

import { useToggleMute, Volume } from "./controls";
import {
  RadioReturnToQueue,
  RadioSavePreview,
  RadioStatusBadge,
  RadioTransportControl,
  type RadioBroadcast,
} from "./radio-controls";
import { useRadioFullscreen } from "./radio-fullscreen";
import { RadioNowPlaying } from "./radio-now-playing";
import { SleepTimerButton } from "./sleep-timer";

function Transport({ children }: { readonly children: ReactNode }) {
  return <RadioTransport value={usePlayer()}>{children}</RadioTransport>;
}

/** Binds the signed-in browser player to its radio output. */
export function MusicPlayer({
  person,
  children,
}: {
  readonly person: string;
  readonly children: ReactNode;
}) {
  const { open } = useRadioSession();

  return (
    <PlayerProvider person={person} mediaBaseUrl={MEDIA_BASE_URL} radio={open}>
      <Transport>{children}</Transport>
    </PlayerProvider>
  );
}

/** Live playback never exposes the suspended song's transport or timeline. */
export function RadioBar() {
  const broadcast = useBroadcast();

  if (broadcast === null) return null;

  return <RadioPlayer broadcast={broadcast} />;
}

function RadioPlayer({ broadcast }: { readonly broadcast: RadioBroadcast }) {
  const { station, title, error, status, leave } = broadcast;
  const [expanded, setExpanded] = useState(false);
  const toggleMute = useToggleMute();

  const fullscreen = useRadioFullscreen(() => setExpanded(false));

  const openFullscreen = () => {
    setExpanded(true);
    fullscreen.enter();
  };

  const closeFullscreen = () => {
    setExpanded(false);
    fullscreen.exit();
  };

  const handleLeave = () => {
    closeFullscreen();
    leave();
  };

  useHotkey(
    HOTKEYS["now-playing.toggle"],
    unlessYielding(() => {
      if (expanded) closeFullscreen();
      else openFullscreen();
    }),
    shortcutOptions,
  );

  useHotkey(HOTKEYS["radio.mute"], unlessYielding(toggleMute), {
    ...shortcutOptions,
    requireReset: true,
  });

  useHotkey(HOTKEYS["radio.return-to-queue"], unlessYielding(handleLeave), {
    ...shortcutOptions,
    requireReset: true,
  });

  return (
    <>
      <section
        aria-label="Player"
        className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-3 gap-y-2 border-t border-border bg-bg px-4 py-2.5 font-sans md:h-20 md:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] md:gap-x-6 md:px-6 md:py-0 dark:border-transparent dark:bg-dark-canvas"
      >
        <div className="flex min-w-0 items-center gap-3">
          <Tooltip label="Radio Now Playing" shortcut={HOTKEYS["now-playing.toggle"].defaultHotkey}>
            <button
              type="button"
              aria-label="Open Radio Now Playing"
              onClick={openFullscreen}
              className="shrink-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <StationArt
                name={station.name}
                artUrl={station.artUrl}
                className="size-10 rounded-sm md:size-12"
              />
            </button>
          </Tooltip>

          <div aria-live="polite" className="flex min-w-0 flex-col gap-0.5">
            <Tooltip
              label="Radio Now Playing"
              shortcut={HOTKEYS["now-playing.toggle"].defaultHotkey}
            >
              <button
                type="button"
                onClick={openFullscreen}
                className="max-w-full self-start truncate text-left font-sans text-base/sm font-semibold text-text outline-none hover:underline focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                {title ?? station.name}
              </button>
            </Tooltip>

            <div className="flex min-w-0 items-center gap-1.5 text-sm/xs text-text-muted">
              <RadioStatusBadge status={status} preview={station.preview} />
              {title !== null ? <span className="truncate">{station.name}</span> : null}
            </div>

            {error !== null ? (
              <p role="alert" className="truncate font-sans text-xs/xs text-danger">
                {error}
              </p>
            ) : null}
          </div>

          {station.preview ? (
            <RadioSavePreview key={station.id} surface="bar" shortcutActive={!expanded} />
          ) : null}
        </div>

        <div className="flex items-center justify-center">
          <RadioTransportControl broadcast={broadcast} surface="bar" />
        </div>

        <div className="flex shrink-0 items-center justify-end gap-1.5 sm:gap-2.5 md:gap-3">
          <RadioReturnToQueue onLeave={handleLeave} surface="bar" />
          <SleepTimerButton live shortcutActive={!expanded} />
          <div className="hidden lg:flex">
            <Volume radioMute={toggleMute} />
          </div>
          <Tooltip label="Full screen" shortcut={HOTKEYS["now-playing.toggle"].defaultHotkey}>
            <button
              type="button"
              aria-label="Full screen"
              aria-expanded={expanded}
              onClick={openFullscreen}
              className="flex size-8 shrink-0 items-center justify-center rounded-full text-text-muted transition-colors outline-none hover:bg-surface hover:text-text focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              <Maximize2Icon aria-hidden className="size-4.5" />
            </button>
          </Tooltip>
        </div>
      </section>

      <RadioNowPlaying
        broadcast={broadcast}
        open={expanded}
        onClose={closeFullscreen}
        onLeave={handleLeave}
        onToggleMute={toggleMute}
      />
    </>
  );
}
