import { SLEEP_FADE_MS } from "@lar-media/contracts/sleep-timer";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Brand } from "effect";
import { act, useSyncExternalStore } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";

import { ConnectPlayer, systemConnectClock } from "./connect-player";
import { usePlaybackSleep } from "./sleep";
import { setup } from "./testing/controller-harness";

type Sleep = PlatformSdk["music"]["sleep"];

type Timer = NonNullable<Awaited<ReturnType<Sleep["get"]>>>;

const timedSleep = (endsAt: number): Sleep => {
  const data: Timer = {
    id: Brand.nominal<Timer["id"]>()("timer"),
    target: { mode: "timed", endsAt },
  };

  const snapshot = { status: "success", data } as const;

  return {
    get: Object.assign(async () => data, {
      watch: () => ({ getSnapshot: () => snapshot, subscribe: () => () => {} }),
      preload: async () => {},
    }),
    cancel: async () => null,
    set: async () => data,
    finish: async () => false,
  };
};

it("fades and stops a live stream at the sleep deadline without a Connect song", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const gains: number[] = [];
  const closed: string[] = [];

  const run = setup({
    radio: (station) => ({
      play: (volume, report) => {
        gains.push(volume);
        report("playing");
      },
      setVolume: (value) => gains.push(value),
      close: () => closed.push(station),
    }),
  });

  const { controller } = run;

  const player = new ConnectPlayer(
    controller,
    { report: async () => Date.now(), albumTracks: async () => [] },
    { ...systemConnectClock, now: () => Date.now() },
  );

  const sleep = timedSleep(Date.now() + 1000);

  const TimerOwner = () => {
    usePlaybackSleep(sleep, controller, player, true, 1, undefined);

    return null;
  };

  let screen: ReactTestRenderer;

  try {
    controller.tuneRadio("station");
    act(() => {
      screen = create(<TimerOwner />);
    });
    vi.advanceTimersByTime(1000 + SLEEP_FADE_MS / 2);
    expect(gains.at(-1)).toBeCloseTo(0.5);
    expect(closed).toEqual([]);
    vi.advanceTimersByTime(SLEEP_FADE_MS / 2);
    expect(controller.getSnapshot().radio?.status).toBe("paused");
    expect(closed).toEqual(["station"]);
    expect(run.sent).toEqual([]);
  } finally {
    act(() => screen.unmount());
    run.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("keeps the native sleep deadline across connections that share the same timer", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  let armed: number | null = null;

  const nativeSleep = (deadline: number | null) => {
    armed = deadline;
  };

  const run = setup({
    radio: () => ({
      nativeSleep,
      play: (_, report) => report("playing"),
      setVolume: () => {},
      close: () => {
        armed = null;
      },
    }),
  });

  const { controller } = run;

  const player = new ConnectPlayer(
    controller,
    { report: async () => Date.now(), albumTracks: async () => [] },
    { ...systemConnectClock, now: () => Date.now() },
  );

  const endsAt = Date.now() + 5000;
  const sleep = timedSleep(endsAt);

  const TimerOwner = () => {
    const local = useSyncExternalStore(controller.subscribe, controller.getSnapshot);

    usePlaybackSleep(sleep, controller, player, local.radio !== null, local.volume, undefined);

    return null;
  };

  let screen: ReactTestRenderer;

  try {
    controller.tuneRadio("one");
    act(() => {
      screen = create(<TimerOwner />);
    });
    expect(armed).toBe(endsAt + SLEEP_FADE_MS);

    for (const station of ["two", "two"]) {
      vi.advanceTimersByTime(1000);
      act(() => {
        controller.tuneRadio(station);
      });
      expect(armed).toBe(endsAt + SLEEP_FADE_MS);
    }
  } finally {
    act(() => screen.unmount());
    run.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("stays paused when the proxy closes the live stream before the native sleep event", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  const ended = vi.fn();

  const run = setup({
    radio: () => ({
      nativeSleep: () => {},
      play: (_, report) => {
        ended.mockImplementation(() => report("error"));
        report("playing");
      },
      setVolume: () => {},
      close: () => {},
    }),
  });

  const { controller } = run;

  const player = new ConnectPlayer(
    controller,
    { report: async () => Date.now(), albumTracks: async () => [] },
    { ...systemConnectClock, now: () => Date.now() },
  );

  const sleep = timedSleep(Date.now() + 1000);

  const TimerOwner = () => {
    usePlaybackSleep(sleep, controller, player, true, 1, undefined);

    return null;
  };

  let screen: ReactTestRenderer;

  try {
    controller.tuneRadio("station");
    act(() => {
      screen = create(<TimerOwner />);
    });
    vi.advanceTimersByTime(1000 + SLEEP_FADE_MS);
    ended();
    expect(controller.getSnapshot().radio?.status).toBe("paused");
  } finally {
    act(() => screen.unmount());
    run.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
