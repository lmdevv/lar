import {
  RadioTransport,
  useBroadcast,
  useRadioLibrary,
  useRadioSession,
} from "@lar-media/player/radio";
import { PlayerProvider, usePlayer } from "@lar-media/player/react";
import { ListMusicIcon, PauseIcon, PlayIcon, CirclePlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { StationArt } from "@/components/radio/stations";
import { Button } from "@/components/ui/button";
import { MEDIA_BASE_URL } from "@/env";
import { Volume } from "./controls";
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

function SavePreview() {
  const library = useRadioLibrary();

  if (!library.canManage) return null;

  return (
    <div>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Save preview"
        title="Save station"
        disabled={library.busy}
        onClick={() => void library.savePreview()}
      >
        <CirclePlusIcon />
      </Button>
      {library.error !== null ? (
        <p role="alert" className="text-sm/xs text-danger">
          {library.error}
        </p>
      ) : null}
    </div>
  );
}

/** Live playback never exposes the suspended song's transport or timeline. */
export function RadioBar() {
  const broadcast = useBroadcast();

  if (!broadcast) return null;
  const { station, title, error, status, toggle, leave } = broadcast;
  const paused = status === "paused";
  const loading = status === "loading" || status === "buffering";

  return (
    <section
      aria-label="Player"
      className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-2 border-t border-border bg-bg px-3 py-3 font-sans sm:grid-cols-[1fr_auto_1fr] sm:gap-4 sm:px-6 sm:py-4 dark:bg-dark-canvas"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <StationArt name={station.name} artUrl={station.artUrl} />
        <div aria-live="polite" className="min-w-0">
          <div className="truncate font-semibold">{title ?? station.name}</div>
          <div className="truncate text-sm/xs text-text-muted">
            <span className="font-semibold text-accent">
              {paused
                ? "Paused"
                : loading
                  ? "Connecting…"
                  : status === "error"
                    ? "Offline"
                    : "Live"}
            </span>
            {station.preview ? " · Preview" : ""}
            {title !== null ? " · " + station.name : ""}
          </div>
          {error !== null ? (
            <p role="alert" className="text-sm/xs text-danger">
              {error}
            </p>
          ) : null}
        </div>
        {station.preview ? <SavePreview key={station.id} /> : null}
      </div>
      {error !== null ? (
        <Button size="sm" onClick={() => void toggle()}>
          Retry
        </Button>
      ) : (
        <Button
          aria-label={paused ? "Play" : "Pause"}
          onClick={() => void toggle()}
          variant="solid"
          size="icon-lg"
          className="size-10"
        >
          {paused ? <PlayIcon fill="currentColor" /> : <PauseIcon fill="currentColor" />}
        </Button>
      )}
      <div className="flex items-center justify-end gap-2 sm:gap-4">
        <Button
          variant="ghost"
          size="sm"
          className="px-2 text-text hover:bg-surface"
          aria-label="Return to queue"
          title="Return to queue"
          onClick={leave}
        >
          <ListMusicIcon className="size-5" />
          <span className="hidden sm:inline">Return to queue</span>
        </Button>
        <SleepTimerButton live />
        <Volume className="hidden lg:flex" />
      </div>
    </section>
  );
}
