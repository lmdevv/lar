import {
  SLEEP_TIMER_OFF,
  SleepTimer,
  setSleepTimer,
  sleepTickMs,
  sleepTimeLeftMs,
  sleepTimerRuns,
  sleepVolume,
  stepSleepTimer,
} from "@lar-media/contracts/sleep-timer";
import type { SleepChoice, SleepReading } from "@lar-media/contracts/sleep-timer";
import { EpochMillis } from "@lar-media/contracts/units";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** A sleep timer kept above the player, so it outlives each episode's player. */
export interface SleepTimerControl {
  readonly timer: SleepTimer;
  /** The running timer's choice, or null when none runs. */
  readonly choice: SleepChoice | null;
  /** How long until it runs out, for the button's label; null when none runs or it is unknown. */
  readonly leftMs: number | null;
  /** What scales the volume the viewer set: below 1 only while the sound fades. */
  readonly volume: number;
  readonly set: (choice: SleepChoice) => void;
  readonly cancel: () => void;
  /** What the player plays now; the player reports each change. */
  readonly report: (reading: SleepReading) => void;
}

/** The state held by `useSleepTimer` across ticks and player reports. */
export interface SleepView {
  readonly timer: SleepTimer;
  /** The running timer's choice, or null when none runs. */
  readonly choice: SleepChoice | null;
  readonly now: EpochMillis;
  readonly reading: SleepReading | null;
}

const wallClock = (): EpochMillis => EpochMillis.make(Date.now());

/** Initial state before any sleep timer is set. */
export const initialSleepView = (now: EpochMillis): SleepView => ({
  timer: SLEEP_TIMER_OFF,
  choice: null,
  now,
  reading: null,
});

const nextSleepView = (
  current: SleepView,
  timer: SleepTimer,
  reading: SleepReading | null,
  now: EpochMillis,
): SleepView => ({
  timer,
  choice: sleepTimerRuns(timer) ? current.choice : null,
  now,
  reading,
});

/** State after setting a sleep timer to `choice` at `now`. */
export const setSleepView = (
  choice: SleepChoice,
  reading: SleepReading | null,
  now: EpochMillis,
): SleepView => ({
  timer: setSleepTimer(choice, now),
  choice,
  now,
  reading,
});

/** State after cancelling any running or slept timer. */
export const cancelSleepView = (current: SleepView): SleepView =>
  SleepTimer.$is("Off")(current.timer)
    ? current
    : { ...current, timer: SLEEP_TIMER_OFF, choice: null };

/** State after advancing the wall clock on a tick. */
export const tickSleepView = (
  current: SleepView,
  reading: SleepReading | null,
  now: EpochMillis,
): SleepView => nextSleepView(current, stepSleepTimer(current.timer, reading, now), reading, now);

/** State after a player report; returns `current` unchanged when the timer does not step. */
export const reportSleepView = (
  current: SleepView,
  reading: SleepReading,
  now: EpochMillis,
): SleepView => {
  const timer = stepSleepTimer(current.timer, reading, now);

  return timer === current.timer ? current : nextSleepView(current, timer, reading, now);
};

/**
 * The sleep timer of the watch screen. It steps on each report and, while a timer runs, on a tick,
 * so its label counts down; closing the player drops it, which cancels it.
 */
export function useSleepTimer(): SleepTimerControl {
  const [view, setView] = useState<SleepView>(() => initialSleepView(wallClock()));

  const latest = useRef<SleepReading | null>(null);

  const tickMs = sleepTickMs(view.timer);

  useEffect(() => {
    if (tickMs === null) return undefined;

    const timer = setInterval(() => {
      setView((current) => tickSleepView(current, latest.current, wallClock()));
    }, tickMs);

    return () => clearInterval(timer);
  }, [tickMs]);

  const set = useCallback((choice: SleepChoice) => {
    setView(setSleepView(choice, latest.current, wallClock()));
  }, []);

  const cancel = useCallback(() => {
    setView(cancelSleepView);
  }, []);

  const report = useCallback((reading: SleepReading) => {
    latest.current = reading;

    const now = wallClock();

    setView((current) => reportSleepView(current, reading, now));
  }, []);

  return useMemo(
    () => ({
      timer: view.timer,
      choice: view.choice,
      leftMs: sleepTimeLeftMs(view.timer, view.reading, view.now),
      volume: sleepVolume(view.timer, view.now),
      set,
      cancel,
      report,
    }),
    [view, set, cancel, report],
  );
}
