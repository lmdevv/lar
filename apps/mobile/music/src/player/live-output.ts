import type { RadioDevice } from "@lar-media/player/radio";
import type { AudioOutput, LockScreenInfo } from "./native-engine";

/** Holds a paused lock screen target without retaining a connection to the station. */
export const liveOutput = (
  open: (url: string) => AudioOutput & { readonly unload: () => void },
) => {
  let current: AudioOutput | null = null;

  const release = () => {
    current?.showOnLockScreen(null, true);
    current?.release();
    current = null;
  };

  const start: RadioDevice["start"] = (url, station, volume, report) => {
    release();
    const output = open(url);
    current = output;

    const infoOf = (text: string | null, details = station): LockScreenInfo => ({
      title: text ?? details.name,
      artist: text === null ? "Live radio" : details.name,
      album: "Radio",
      artworkUrl: details.artUrl,
    });

    let shown = infoOf(null);

    const title = (text: string | null, details = station) => {
      shown = infoOf(text, details);
      output.showOnLockScreen(shown, true);
    };

    let started = false;

    const stop = output.subscribe((status) => {
      if (status.error !== null || status.finished) report("error");
      else if (status.control === "playing") {
        started = true;
        report("playing");
      } else if (status.control === "waiting") report("buffering");
      else if (started) report("paused");
    });

    output.setVolume(volume);
    title(null);
    output.play();

    return {
      title,
      setVolume: (value) => output.setVolume(value),
      close: () => {
        stop();
        output.pause();
        output.unload();

        // Refresh Now Playing after unloading so iOS reports a zero playback rate.
        if (current === output) output.showOnLockScreen(shown, true);
      },
    };
  };

  return { start, release, player: () => current?.id ?? null };
};
