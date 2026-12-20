import { expect, it } from "vitest";

import { FakeOutput } from "./fake-output";
import { liveOutput } from "./live-output";

const station = { name: "Aurora FM", id: "one", stationuuid: null, artUrl: null, preview: false };

type NowPlayingProbe = FakeOutput & {
  readonly unload: () => void;
  readonly lockScreenRate: () => number | null;
};

// Mirrors expo-audio's MediaController: playbackStatusUpdate and setActiveForLockScreen write
// the rate, while pause(), replace(null), and AVPlayerItemDidPlayToEndTime leave it stale.
const makeProbe = (url: string, id: string): NowPlayingProbe => {
  const output = new FakeOutput(url, id);
  let rate: number | null = null;
  const baseShow = output.showOnLockScreen;
  const baseReady = output.ready.bind(output);
  const baseFinish = output.finish.bind(output);

  output.showOnLockScreen = (info, live) => {
    baseShow(info, live);

    if (info === null) {
      rate = null;

      return;
    }

    if (rate !== 1 || (!output.wantsPlay && !output.loaded)) {
      rate = output.samplePlayback().control === "playing" ? 1 : 0;
    }
  };

  output.ready = (live, durationMs) => {
    baseReady(live, durationMs);

    if (output.lockScreen?.info !== null && output.samplePlayback().control === "playing") {
      rate = 1;
    }
  };

  output.finish = () => {
    const wasPlaying = output.samplePlayback().control === "playing";
    baseFinish();

    if (wasPlaying && output.lockScreen?.info !== null) rate = 1;
  };

  return Object.assign(output, {
    unload: () => {
      output.loaded = false;
    },
    lockScreenRate: () => rate,
  });
};

it("shows the station then the live title, disconnects on pause and releases the lock screen on return", () => {
  const first = new FakeOutput("first", "one");
  const second = new FakeOutput("second", "two");
  const disconnected: string[] = [];

  const device = liveOutput((url) =>
    Object.assign(url === "first" ? first : second, { unload: () => disconnected.push(url) }),
  );

  const states: string[] = [];
  const stream = device.start("first", station, 1, (state) => states.push(state));
  first.ready(true);
  expect(first.lockScreen).toMatchObject({ live: true, info: { title: "Aurora FM" } });
  expect(states.at(-1)).toBe("playing");
  stream.title("Night Lights");
  expect(first.lockScreen).toMatchObject({
    live: true,
    info: { title: "Night Lights", artist: "Aurora FM" },
  });
  stream.title(null, { ...station, name: "Studio", artUrl: "data:image/png;base64,example" });
  expect(first.lockScreen).toMatchObject({
    live: true,
    info: { title: "Studio", artworkUrl: "data:image/png;base64,example" },
  });
  first.pause();
  expect(states.at(-1)).toBe("paused");
  stream.close();
  expect(disconnected).toEqual(["first"]);
  expect(device.player()).toBe("one");
  const resumed = device.start("second", station, 1, (state) => states.push(state));
  expect(first.released).toBe(true);
  expect(device.player()).toBe("two");
  second.ready(true);
  first.notifyPlayingLate();
  second.finish();
  expect(states.at(-1)).toBe("error");
  resumed.close();
  device.release();
  expect(second.released).toBe(true);
  expect(device.player()).toBeNull();
  expect(disconnected).toEqual(["first", "second"]);
});

it("clears the Now Playing playback rate when a live stream is interrupted and recovers on retry", () => {
  const first = makeProbe("first", "one");
  const second = makeProbe("second", "two");
  const device = liveOutput((url) => (url === "first" ? first : second));
  const states: string[] = [];

  const stream = device.start("first", station, 1, (state) => states.push(state));
  expect(first.lockScreenRate()).toBe(0);
  first.ready(true);
  expect(first.lockScreenRate()).toBe(1);
  stream.title("Night Lights");
  expect(first.lockScreenRate()).toBe(1);

  first.finish();
  expect(states.at(-1)).toBe("error");
  stream.close();
  expect(first.lockScreenRate()).toBe(0);
  expect(device.player()).toBe("one");

  const retried = device.start("second", station, 1, (state) => states.push(state));
  expect(first.released).toBe(true);
  expect(first.lockScreenRate()).toBeNull();
  expect(second.lockScreenRate()).toBe(0);
  second.ready(true);
  expect(second.lockScreenRate()).toBe(1);

  second.fail("stream lost");
  expect(states.at(-1)).toBe("error");
  retried.close();
  expect(second.lockScreenRate()).toBe(0);

  device.release();
  expect(second.lockScreenRate()).toBeNull();
  expect(device.player()).toBeNull();
});
