import { RadioTransport, useBroadcast, useRadioSession } from "@lar-media/player/radio";
import { PlayerProvider, usePlayer } from "@lar-media/player/react";
import { ListMusicIcon, PauseIcon, PlayIcon, RadioIcon } from "lucide-react";
import type { ReactNode } from "react";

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
      className="flex shrink-0 flex-wrap items-center gap-3 border-t border-border bg-bg px-4 py-3 md:gap-6 md:px-6 dark:bg-dark-canvas"
    >
      <div className="flex min-w-0 flex-1 items-center gap-3">
        {station.artUrl !== null ? (
          <img className="size-12 rounded-md object-cover" alt="" src={station.artUrl} />
        ) : (
          <div className="grid size-12 shrink-0 place-items-center rounded-md bg-accent/10 text-accent">
            <RadioIcon aria-hidden />
          </div>
        )}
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
        </div>
      </div>
      {error !== null ? (
        <div role="alert" className="flex items-center gap-2 text-sm/xs">
          {error}
          <Button size="sm" onClick={() => void toggle()}>
            Retry
          </Button>
        </div>
      ) : (
        <Button
          aria-label={paused ? "Play" : "Pause"}
          onClick={() => void toggle()}
          className="size-10 rounded-full"
        >
          {paused ? <PlayIcon /> : <PauseIcon />}
        </Button>
      )}
      <div className="flex grow items-center justify-end gap-4">
        <Button variant="secondary" size="sm" onClick={leave}>
          <ListMusicIcon />
          Return to queue
        </Button>
        <SleepTimerButton live />
        <Volume className="hidden md:flex" />
      </div>
    </section>
  );
}
