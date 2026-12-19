import { createAudioPlayer, setAudioModeAsync } from "expo-audio";
import type { AudioMetadata, AudioPlayer, AudioStatus } from "expo-audio";

import type { AudioOutput, LockScreenInfo, OutputControl, OutputStatus } from "./native-engine";

/**
 * The part of the app's `RemoteCommands` module that learns which player expo-audio has on the
 * lock screen, so each play and pause it forwards names the player it acted on.
 */
export interface LockScreenPlayers {
  /** `player`, known as `id`, is now on the lock screen. */
  readonly follow: (player: AudioPlayer, id: string) => void;
  /** The player `id` left the lock screen or was released, if it was the one there. */
  readonly unfollow: (id: string) => void;
}

const STATUS_INTERVAL_MS = 250;

let session: Promise<void> | null = null;

/** The audio session is set up, so a player can start at once. */
let sessionSet = false;

const setUpSession = async (): Promise<void> => {
  try {
    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: "doNotMix",
    });
    sessionSet = true;
  } catch {
    session = null;
  }
};

const audioSession = (): Promise<void> => {
  session ??= setUpSession();

  return session;
};

const controlOf = (status: AudioStatus): OutputControl => {
  if (status.timeControlStatus === "playing") return "playing";

  return status.timeControlStatus === "waitingToPlayAtSpecifiedRate" ? "waiting" : "paused";
};

const outputStatus = (status: AudioStatus, currentTime: number): OutputStatus => ({
  loaded: status.isLoaded,
  control: controlOf(status),
  // expo-audio reports an end at the item's length, even once a seek has moved the player back.
  positionMs:
    (status.didJustFinish && Number.isFinite(currentTime) ? currentTime : status.currentTime) *
    1000,
  // expo-audio reports an unknown length (a live transcode) as 0.
  durationMs: status.isLoaded && status.duration > 0 ? status.duration * 1000 : null,
  finished: status.didJustFinish,
  error: status.error,
});

const lockScreenMetadata = (info: LockScreenInfo): AudioMetadata => {
  const metadata: AudioMetadata = {
    title: info.title,
    artist: info.artist,
    albumTitle: info.album,
  };

  if (info.artworkUrl !== null) metadata.artworkUrl = info.artworkUrl;

  return metadata;
};

/**
 * Opens `url` on a new expo-audio player, paused. It tells `lockScreen` when the engine puts the
 * player on the lock screen, and when the player leaves it or is released.
 */
export const openExpoOutput = (
  url: string,
  lockScreen: LockScreenPlayers,
  radio = false,
): AudioOutput & { readonly unload: () => void } => {
  void audioSession();

  const player = createAudioPlayer(
    { uri: url },
    {
      updateInterval: STATUS_INTERVAL_MS,
      keepAudioSessionActive: true,
      allowsExternalPlayback: radio,
    },
  );

  let wantsPlay = false;
  let starting = false;
  let measuredMs = 0;
  let released = false;
  let seeking: Promise<void> = Promise.resolve();
  let seeksInFlight = 0;
  const { id } = player;

  return {
    id,
    unload: () => player.replace(null),
    samplePlayback: () => {
      const currentTime = player.currentTime;

      if (Number.isFinite(currentTime)) measuredMs = currentTime * 1000;

      return {
        positionMs: measuredMs,
        control: starting ? "waiting" : controlOf(player.currentStatus),
      };
    },
    play: () => {
      wantsPlay = true;

      // Started at once, a song handed over at another's end already plays when the lock screen
      // names it, so a toggle there pauses it instead of starting it.
      if (sessionSet && seeksInFlight === 0) {
        player.play();

        return;
      }

      starting = true;

      const start = async (): Promise<void> => {
        try {
          await Promise.all([audioSession(), seeking.catch(() => undefined)]);

          if (wantsPlay && !released) player.play();
        } finally {
          starting = false;
        }
      };

      void start();
    },
    pause: () => {
      wantsPlay = false;
      starting = false;
      player.pause();
    },
    seek: (positionMs) => {
      const landing = player.seekTo(positionMs / 1000);

      const landed = (): void => {
        seeksInFlight -= 1;
      };

      seeksInFlight += 1;
      seeking = landing;
      void landing.then(landed, landed);

      return landing;
    },
    setVolume: (volume) => {
      player.volume = volume;
    },
    setRate: (rate) => {
      player.setPlaybackRate(rate, "high");
    },
    showOnLockScreen: (info, live) => {
      if (info === null) {
        player.setActiveForLockScreen(false);
        lockScreen.unfollow(id);

        return;
      }

      player.setActiveForLockScreen(true, lockScreenMetadata(info), {
        showSeekForward: false,
        showSeekBackward: false,
        isLiveStream: live,
      });
      lockScreen.follow(player, id);
    },
    subscribe: (listener) => {
      const subscription = player.addListener("playbackStatusUpdate", (status) => {
        listener(outputStatus(status, player.currentTime));
      });

      return () => {
        subscription.remove();
      };
    },
    release: () => {
      released = true;
      lockScreen.unfollow(id);
      // `remove()` only forgets the player and leaves it playing until garbage collection;
      // `release()` stops it and frees it now.
      player.release();
    },
  };
};
