import {
  formatSleepTimeLeft,
  SLEEP_FADE_MS,
  SleepTimer,
  sleepVolume,
} from "@lar-media/contracts/sleep-timer";
import { EpochMillis } from "@lar-media/contracts/units";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { useEffect, useRef, useState } from "react";

import type { ConnectPlayer } from "./connect-player";
import type { PlaybackController } from "./playback-controller";

type Sleep = PlatformSdk["music"]["sleep"];

type Timer = NonNullable<Awaited<ReturnType<Sleep["get"]>>>;

/** The phone can fade and pause the AVPlayer while JavaScript timers are suspended. */
export type NativeSleep = (pauseAtMs: number | null, fadeMs: number, volume: number) => void;

/** The Movies fade, based on the server clock or the remaining audio of the last song. */
export const musicGain = (leftMs: number, time: number): number => {
  const now = EpochMillis.make(Math.round(time));
  const pausesAt = EpochMillis.make(Math.max(0, Math.round(time + leftMs)));

  return sleepVolume(SleepTimer.Fading({ pausesAt }), now);
};

/** Follow the timer only on the device that owns the sound. Pause even when disconnected. */
export function usePlaybackSleep(
  sleep: Sleep,
  controller: PlaybackController,
  player: ConnectPlayer,
  active: boolean,
  volume: number,
  nativeSleep: NativeSleep | undefined,
) {
  const result = usePlatformQuery(sleep.get, {});
  const timer = result.status === "success" && active ? result.data : null;
  const live = controller.getSnapshot().radio !== null;
  const schedule = live ? controller.radioSleep : nativeSleep;
  const slept = useRef<Timer["id"] | null>(null);

  useEffect(() => {
    const target = timer?.target;

    if (!live || target?.mode !== "timed") return undefined;
    controller.setRadioSleepDue(() => player.serverNow() >= target.endsAt + SLEEP_FADE_MS);

    return () => controller.setRadioSleepDue(null);
  }, [timer, controller, player, live]);

  useEffect(() => {
    if (timer === null || timer.id === slept.current) return undefined;
    const { id, target } = timer;

    if (live && target.mode !== "timed") return undefined;

    if (target.mode === "timed" && schedule !== undefined) {
      schedule(
        Date.now() + target.endsAt + SLEEP_FADE_MS - player.serverNow(),
        SLEEP_FADE_MS,
        volume,
      );

      return () => schedule(null, SLEEP_FADE_MS, volume);
    }

    if (target.mode !== "timed") {
      controller.setSleepEnd({
        target,
        finish: (itemKey) => sleep.finish({ id, itemKey }),
      });
    }

    let timeout: ReturnType<typeof setTimeout>;

    const tick = () => {
      const now = player.serverNow();

      const left =
        target.mode === "timed" ? target.endsAt + SLEEP_FADE_MS - now : controller.sleepRemaining();

      controller.setSleepGain(left === null ? 1 : musicGain(left, now));

      if (target.mode === "timed" && left !== null && left <= 0) {
        if (player.started || live) {
          slept.current = id;
          controller.pauseForSleep();

          if (!controller.followsSession) controller.setSleepGain(1);
        }

        return;
      }

      // An absolute timer needs no audio ticks before its fade. A seek can change an end timer.
      timeout = setTimeout(
        tick,
        target.mode === "timed" && left !== null
          ? Math.min(left, Math.max(200, target.endsAt - now))
          : 200,
      );
    };

    tick();

    return () => {
      clearTimeout(timeout);
      controller.setSleepGain(1);
      controller.setSleepEnd(null);
    };
  }, [timer, controller, player, sleep, schedule, volume, live]);
}

const labelOf = ({ target }: Timer, now: number): string => {
  if (target.mode === "album") return "End of album";

  if (target.mode === "song") return "End of song";

  return target.endsAt <= now ? "Fading out" : formatSleepTimeLeft(target.endsAt - now);
};

/** Both Music clients show the same choices and the same listener's countdown. */
export function useSleepTimer() {
  const { sleep } = usePlatform().music;
  const result = usePlatformQuery(sleep.get, {});
  const timer = result.status === "success" ? result.data : null;
  const [now, setNow] = useState(Date.now);
  const timed = timer?.target.mode === "timed";
  useEffect(() => {
    if (!timed) return undefined;
    setNow(Date.now());
    const interval = setInterval(() => setNow(Date.now()), 1000);

    return () => clearInterval(interval);
  }, [timed]);

  return {
    label: timer === null ? null : labelOf(timer, now),
    set: (choice: number | "album" | "song") =>
      sleep.set(
        choice === "album" || choice === "song"
          ? { mode: choice }
          : { mode: "timed", minutes: choice },
      ),
    cancel: () => (timer === null ? Promise.resolve(null) : sleep.cancel({ id: timer.id })),
  };
}
