import { expect, it } from "vitest";

import { FakeOutput } from "./fake-output";
import { liveOutput } from "./live-output";

const station = { name: "Aurora FM", id: "one", stationuuid: null, artUrl: null, preview: false };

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
