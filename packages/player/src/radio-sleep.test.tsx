import { SLEEP_FADE_MS } from "@lar-media/contracts/sleep-timer";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import { Brand } from "effect";
import { act, useSyncExternalStore } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { expect, it, vi } from "vitest";

import { ConnectPlayer, systemConnectClock } from "./connect-player";
import type { RadioState } from "./playback-controller";
import { radioStream, type RadioDevice } from "./radio-stream";
import { usePlaybackSleep } from "./sleep";
import { entry, queueOf, setup } from "./testing/controller-harness";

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

it("rearms a shared native radio sleep timer across station switches, reconnects, pause/resume, and queue return", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();

  interface SleepCall {
    readonly target: "radio" | "song";
    readonly deadline: number | null;
    readonly fadeMs: number;
    readonly volume: number;
  }

  const calls: SleepCall[] = [];
  let radioArmed: number | null = null;
  let songArmed: number | null = null;
  const started: string[] = [];
  const closed: string[] = [];

  const device: RadioDevice = {
    nativeSleep: (deadline, fadeMs, volume) => {
      radioArmed = deadline;
      calls.push({ target: "radio", deadline, fadeMs, volume });
    },
    fetch: async () => new Response(null, { status: 204 }),
    start: (_url, station, _volume, report) => {
      started.push(station.id);
      report("playing");

      return {
        title: () => {},
        setVolume: () => {},
        close: () => {
          closed.push(station.id);
          radioArmed = null;
        },
      };
    },
  };

  const songNativeSleep = (deadline: number | null, fadeMs: number, volume: number) => {
    songArmed = deadline;
    calls.push({ target: "song", deadline, fadeMs, volume });
  };

  const radioApi = {
    play: async ({ stationId }: { readonly stationId: RadioState["stationId"] }) => ({
      stationId,
      ticket: `ticket-${stationId}`,
      expiresAt: Date.now() + 60_000,
      streamPath: `/stream/${stationId}`,
      metadataPath: `/meta/${stationId}`,
    }),
  };

  const run = setup({
    radio: (stationId) =>
      radioStream(
        radioApi,
        "https://lar.example",
        stationId,
        { id: stationId, name: stationId, artUrl: null, stationuuid: null, preview: false },
        device,
        () => {},
      ),
  });

  const { controller } = run;

  const player = new ConnectPlayer(
    controller,
    { report: async () => Date.now(), albumTracks: async () => [] },
    { ...systemConnectClock, now: () => Date.now() },
  );

  const endsAt = Date.now() + 5000;
  const deadline = endsAt + SLEEP_FADE_MS;
  const sleep = timedSleep(endsAt);
  const queue = queueOf([entry("a", "1")], "1", { revision: 1 });

  const TimerOwner = () => {
    const local = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
    const active = local.radio !== null || controller.playingHere() !== null;

    usePlaybackSleep(sleep, controller, player, active, local.volume, songNativeSleep);

    return null;
  };

  let screen: ReactTestRenderer;

  try {
    controller.sync(queue);
    await controller.togglePlay();
    await act(async () => {
      screen = create(<TimerOwner />);
    });
    expect(songArmed).toBe(deadline);

    await act(async () => {
      controller.tuneRadio("station-a");
      await Promise.resolve();
    });
    expect(started).toEqual(["station-a"]);
    expect(songArmed).toBeNull();
    expect(radioArmed).toBe(deadline);

    vi.advanceTimersByTime(1000);
    await act(async () => {
      controller.tuneRadio("station-b");
      await Promise.resolve();
    });
    expect(closed).toEqual(["station-a"]);
    expect(started).toEqual(["station-a", "station-b"]);
    expect(radioArmed).toBe(deadline);

    vi.advanceTimersByTime(1000);
    await act(async () => {
      controller.tuneRadio("station-b");
      await Promise.resolve();
    });
    expect(closed).toEqual(["station-a", "station-b"]);
    expect(started).toEqual(["station-a", "station-b", "station-b"]);
    expect(radioArmed).toBe(deadline);

    vi.advanceTimersByTime(500);
    await act(async () => {
      await controller.togglePlay();
    });
    expect(controller.getSnapshot().radio?.status).toBe("paused");
    expect(radioArmed).toBeNull();

    vi.advanceTimersByTime(500);
    await act(async () => {
      await controller.togglePlay();
      await Promise.resolve();
    });
    expect(controller.getSnapshot().radio?.status).toBe("playing");
    expect(radioArmed).toBe(deadline);

    vi.advanceTimersByTime(500);
    await act(async () => {
      controller.returnToQueue();
    });
    expect(controller.getSnapshot()).toMatchObject({
      radio: null,
      current: "1",
      engineStatus: "paused",
    });
    expect(radioArmed).toBeNull();
    expect(songArmed).toBeNull();

    await act(async () => {
      await controller.togglePlay();
    });
    expect(songArmed).toBe(deadline);
    expect(calls).toEqual([
      { target: "song", deadline, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "song", deadline: null, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline: null, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline: null, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline: null, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "radio", deadline: null, fadeMs: SLEEP_FADE_MS, volume: 1 },
      { target: "song", deadline, fadeMs: SLEEP_FADE_MS, volume: 1 },
    ]);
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
