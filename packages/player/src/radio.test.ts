import { describe, expect, it } from "vitest";

import { ConnectPlayer, systemConnectClock } from "./connect-player";
import type { RadioState, RadioStream } from "./playback-controller";
import { entry, queueOf, settle, setup } from "./testing/controller-harness";

const queue = queueOf([entry("a", "1"), entry("b", "2")], "1", { revision: 1 });

const radioPlayer = () => {
  const opened: string[] = [];
  const closed: string[] = [];
  const volumes: number[] = [];
  const reports: Array<(status: RadioState["status"]) => void> = [];

  const radio = (stationId: string): RadioStream => ({
    play: (volume, report) => {
      opened.push(stationId);
      volumes.push(volume);
      reports.push(report);
    },
    close: () => closed.push(stationId),
    setVolume: (volume) => volumes.push(volume),
  });

  return { ...setup({ radio, mse: true, jumpRevisions: [2] }), opened, closed, volumes, reports };
};

describe("live radio", () => {
  it("suspends a playing queue once and returns paused without a new song start", async () => {
    const run = radioPlayer();
    const { controller, record, opened, closed, reports, systemControls } = run;

    try {
      controller.sync(queue);
      await controller.togglePlay();
      run.listen(185_000);
      await settle();
      expect(record.preloads.at(-1)?.url).toContain("/stream/b?");
      const sent = [...run.sent];

      expect(controller.tuneRadio("station-a")).toBe(true);
      reports[0]?.("playing");
      expect(controller.getSnapshot()).toMatchObject({
        current: null,
        engineStatus: "idle",
        ready: null,
        radio: {
          stationId: "station-a",
          durationMs: null,
          status: "playing",
          controls: {
            progress: false,
            gapless: false,
            crossfade: false,
            seek: false,
            previous: false,
            next: false,
            shuffle: false,
            repeat: false,
            timedSleep: true,
            endSleep: false,
          },
        },
      });
      expect(controller.reportedHere()).toBeNull();
      expect(run.saved.at(-1)).toEqual({ itemId: "1", positionMs: 185_000 });
      expect(controller.radioReturnId()).toBe("1");
      expect(controller.sampledPositionMs("1")).toBe(185_000);
      controller.tuneRadio("station-b");
      reports[0]?.("error");
      systemControls.handlers?.pause();
      systemControls.handlers?.pause();
      reports[1]?.("playing");
      expect(controller.getSnapshot().radio?.status).toBe("paused");
      systemControls.handlers?.play();
      systemControls.handlers?.play();
      reports[2]?.("playing");
      expect(opened).toEqual(["station-a", "station-b", "station-b"]);
      expect(closed).toEqual(["station-a", "station-b"]);
      expect(controller.getSnapshot().radio?.status).toBe("playing");

      run.engine().finish();
      expect(record.played).toHaveLength(1);
      run.listen(50_000);
      run.engine().emit({ type: "advanced", key: "b" });
      expect(controller.positionMs()).toBe(0);
      controller.returnToQueue();
      reports[2]?.("error");
      await settle();
      expect(controller.getSnapshot()).toMatchObject({
        current: "1",
        radio: null,
        engineStatus: "paused",
      });
      expect(controller.positionMs()).toBe(185_000);
      expect(controller.radioReturnId()).toBeNull();
      expect(closed).toEqual(opened);
      expect(run.sent).toEqual(sent);
      expect(run.ends).toEqual([]);
      expect(run.history).toHaveLength(1);
      expect(record.loads).toHaveLength(1);
      await controller.togglePlay();
      expect(record.loads.at(-1)?.startMs).toBe(185_000);
      expect(controller.playingHere()?.playing).toBe(true);
      run.listen(5_000);
      controller.release();
      await settle();
      expect(run.listened).toMatchObject([{ trackId: "a", end: "stopped", heardMs: 190_000 }]);
      expect(run.history).toHaveLength(1);
    } finally {
      run.stop();
    }
  });

  it("records a suspended song as stopped at tune time if another song plays next", async () => {
    const run = radioPlayer();
    const { controller } = run;

    try {
      controller.sync(queue);
      await controller.togglePlay();
      run.listen(60_000);
      const tunedAt = run.clock.now;

      controller.tuneRadio("news");
      run.pass(30_000);
      controller.returnToQueue();
      controller.sync({ ...queue, current: "2", revision: 2 });
      expect(run.listened).toEqual([]);
      await controller.togglePlay();
      run.listen(5_000);
      controller.release();
      await settle();
      expect(run.listened).toMatchObject([
        { trackId: "a", end: "stopped", heardMs: 60_000, endedAt: tunedAt },
        { trackId: "b", end: "stopped", heardMs: 5_000 },
      ]);
    } finally {
      run.stop();
    }
  });

  it("finishes teardown even if the stream fails to close", async () => {
    const run = setup({
      radio: () => ({
        play: (_, report) => report("playing"),
        setVolume: () => {},
        close: () => {
          throw new Error("Cannot close station");
        },
      }),
    });

    const { controller } = run;

    controller.sync(queue);
    await controller.togglePlay();
    run.listen(5_000);
    controller.tuneRadio("news");
    run.stop();
    expect(controller.getSnapshot().radio).toBeNull();
    expect(controller.tuneRadio("jazz")).toBe(false);
    expect(run.systemControls.handlers).toBeNull();
    expect(run.saved.at(-1)).toEqual({ itemId: "1", positionMs: 5_000 });
  });

  it.each(["open", "play"])("restores the same listen if radio %s throws", async (failure) => {
    let closes = 0;

    const run = setup({
      radio: () => {
        if (failure === "open") throw new Error("Cannot open station");

        return {
          play: () => {
            throw new Error("Cannot play station");
          },
          setVolume: () => {},
          close: () => {
            closes++;
          },
        };
      },
    });

    const { controller } = run;

    try {
      controller.sync(queue);
      await controller.togglePlay();
      run.listen(60_000);
      await settle();
      const sent = [...run.sent];

      expect(controller.tuneRadio("news")).toBe(true);
      expect(controller.getSnapshot().radio).toMatchObject({ stationId: "news", status: "error" });
      controller.returnToQueue();
      expect(controller.getSnapshot()).toMatchObject({
        radio: null,
        current: "1",
        engineStatus: "paused",
      });
      expect(controller.positionMs()).toBe(60_000);
      expect(closes).toBe(failure === "open" ? 0 : 1);
      expect(run.sent).toEqual(sent);
      await controller.togglePlay();
      run.listen(60_000);
      await settle();
      expect(run.history.map((start) => start.trackId)).toEqual(["a"]);
      expect(run.listened).toEqual([]);
    } finally {
      run.stop();
    }
  });

  it.each(["error", "paused", "pause", "retune", "return"] as const)(
    "preserves a return to the queue during stream close on %s",
    async (action) => {
      const reports: Array<(status: RadioState["status"]) => void> = [];

      const run = setup({
        radio: () => ({
          play: (_, report) => reports.push(report),
          setVolume: () => {},
          close: () => run.controller.returnToQueue(),
        }),
      });

      const { controller } = run;

      try {
        controller.sync(queue);
        controller.tuneRadio("one");
        reports[0]?.("playing");

        let tuned: boolean | undefined;

        if (action === "pause") await controller.togglePlay();
        else if (action === "retune") tuned = controller.tuneRadio("two");
        else if (action === "return") controller.returnToQueue();
        else reports[0]?.(action);

        if (action === "retune") expect(tuned).toBe(false);
        expect(controller.getSnapshot()).toMatchObject({
          radio: null,
          current: "1",
          engineStatus: "paused",
        });
        expect(reports).toHaveLength(1);
      } finally {
        run.stop();
      }
    },
  );

  it("preserves a station change started during stream close", () => {
    const opened: string[] = [];

    const run = setup({
      radio: (stationId) => ({
        play: (_, report) => {
          opened.push(stationId);
          report("playing");
        },
        setVolume: () => {},
        close: () => {
          if (stationId === "one") run.controller.tuneRadio("three");
        },
      }),
    });

    const { controller } = run;

    try {
      controller.tuneRadio("one");
      expect(controller.tuneRadio("two")).toBe(false);
      expect(controller.getSnapshot().radio).toMatchObject({
        stationId: "three",
        status: "playing",
      });
      expect(opened).toEqual(["one", "three"]);
    } finally {
      run.stop();
    }
  });

  it.each(["stop", "session"] as const)(
    "blocks a station change started during stream close on %s",
    (action) => {
      const opened: string[] = [];
      const closed: string[] = [];

      const run = setup({
        radio: (stationId) => ({
          play: (_, report) => {
            opened.push(stationId);
            report("playing");
          },
          setVolume: () => {},
          close: () => {
            closed.push(stationId);

            if (stationId === "one") run.controller.tuneRadio("two");
          },
        }),
      });

      const { controller, systemControls } = run;

      try {
        controller.tuneRadio("one");

        if (action === "stop") {
          run.stop();
        } else {
          const controls = systemControls.handlers;

          if (controls === null) throw new Error("Missing system controls");
          controller.followSession({
            controls,
            startAt: () => ({ playing: false, positionMs: 0 }),
          });
        }

        expect(controller.getSnapshot().radio).toBeNull();
        expect(opened).toEqual(["one"]);
        expect(closed).toEqual(["one"]);
      } finally {
        run.stop();
      }
    },
  );

  it("ignores late callbacks even if the device reuses its player", () => {
    const reports: Array<(status: RadioState["status"]) => void> = [];

    const stream: RadioStream = {
      play: (_, report) => reports.push(report),
      close: () => {},
      setVolume: () => {},
    };

    const run = setup({ radio: () => stream });

    try {
      run.controller.tuneRadio("one");
      run.controller.tuneRadio("two");
      reports[1]?.("playing");
      reports[0]?.("error");
      expect(run.controller.getSnapshot().radio).toMatchObject({
        stationId: "two",
        status: "playing",
      });
    } finally {
      run.stop();
    }
  });

  it("keeps a paused song and ignores its end timer during radio", async () => {
    const run = radioPlayer();
    const { controller } = run;

    try {
      controller.sync(queue);
      await controller.togglePlay();
      run.listen(194_000);
      await controller.togglePlay();

      const end = {
        target: { mode: "song", itemKey: "1" } as const,
        finish: async () => true,
      };

      controller.setSleepEnd(end);
      expect(controller.sleepRemaining()).toBe(6_000);
      controller.setSleepGain(0.6);
      controller.tuneRadio("one");
      controller.setSleepEnd(end);
      expect(run.volumes.at(-1)).toBe(1);
      expect(controller.sleepRemaining()).toBeNull();
      controller.returnToQueue();
      controller.returnToQueue();
      expect(controller.positionMs()).toBe(194_000);
      expect(controller.getSnapshot().engineStatus).toBe("paused");
      expect(run.closed).toEqual(["one"]);
    } finally {
      run.stop();
    }
  });

  it("blocks music transport, mode writes, and incoming Connect loads", async () => {
    const run = radioPlayer();
    const { controller, systemControls, record, sent } = run;

    const player = new ConnectPlayer(
      controller,
      {
        report: async () => Date.now(),
        albumTracks: async () => [],
      },
      systemConnectClock,
    );

    const stop = player.start();
    let writes = 0;

    const shuffle = () =>
      controller.runQueueCommand(async () => {
        writes++;
      });

    try {
      controller.sync(queue);
      expect(controller.tuneRadio("https://outside.invalid/")).toBe(false);
      expect(controller.getSnapshot().current).toBe("1");
      controller.tuneRadio("news");
      controller.primeOutput();
      controller.seek(9000);
      await controller.next();
      await controller.previous();
      await controller.jump("2");
      await controller.playTracks(["b"]);
      await shuffle();
      systemControls.handlers?.seekTo(8000);
      systemControls.handlers?.next();
      systemControls.handlers?.previous();
      player.take({
        revision: 1,
        ask: {
          kind: "load",
          loadRevision: 1,
          playing: true,
          positionMs: 0,
          at: Date.now(),
          item: { domain: "music", ref: { type: "track", id: "c" } },
        },
      });
      await settle();
      expect(writes).toBe(0);
      expect(sent).toEqual([]);
      expect(record).toMatchObject({ seeks: [], loads: [], preloads: [], unlocks: 0 });
      controller.sync({ ...queue, current: "2", revision: 2 });
      expect(controller.getSnapshot().radio?.stationId).toBe("news");
      expect(controller.radioReturnId()).toBe("2");
      expect(controller.sampledPositionMs("2")).toBe(0);
      controller.returnToQueue();
      expect(controller.getSnapshot().current).toBe("2");
      expect(controller.positionMs()).toBe(0);
      await shuffle();
      expect(writes).toBe(1);
    } finally {
      stop();
      run.stop();
    }
  });

  it("closes radio when a Jam takes over and leaves the suspended queue for later", async () => {
    const run = radioPlayer();
    const { controller, closed, reports, systemControls } = run;

    try {
      controller.sync(queue);
      await controller.togglePlay();
      run.listen(7_000);
      controller.tuneRadio("news");
      const controls = systemControls.handlers;

      if (controls === null) throw new Error("Missing system controls");
      controller.followSession({ controls, startAt: () => ({ playing: false, positionMs: 0 }) });
      expect(closed).toEqual(["news"]);
      reports[0]?.("playing");
      expect(controller.getSnapshot().radio).toBeNull();
      expect(controller.tuneRadio("jazz")).toBe(false);
      controller.followSession(null);
      controller.sync(queue);
      expect(controller.positionMs()).toBe(7_000);
    } finally {
      run.stop();
    }
  });

  it("keeps a rejected queue move and shuffle out of the station state", async () => {
    const { controller, gates, reports, stop } = radioPlayer();

    try {
      controller.sync(queue);
      gates.jump.holding = true;
      const jump = controller.jump("2");
      const shuffle = controller.runQueueCommand(() => Promise.reject(new Error("Shuffle failed")));

      controller.tuneRadio("news");
      reports[0]?.("playing");
      gates.jump.fail("2", "No such queue entry");
      await Promise.all([jump, shuffle]);
      expect(controller.getSnapshot()).toMatchObject({ radio: { status: "playing" }, error: null });
      controller.returnToQueue();
      expect(controller.getSnapshot().current).toBe("1");
    } finally {
      stop();
    }
  });

  it("preserves an unconfirmed jump and accepts the server's later move", async () => {
    const run = radioPlayer();
    const { controller } = run;

    try {
      controller.sync(queue);
      await controller.jump("2");
      await settle();
      run.listen(5_000);
      controller.tuneRadio("news");
      controller.sync(queue);
      controller.returnToQueue();
      expect(controller.getSnapshot().current).toBe("2");
      expect(controller.positionMs()).toBe(5_000);
      controller.tuneRadio("news");
      controller.sync({ ...queue, revision: 3 });
      controller.returnToQueue();
      expect(controller.getSnapshot().current).toBe("1");
      expect(controller.positionMs()).toBe(0);
    } finally {
      run.stop();
    }
  });

  it("fences late songs and stream failures, fades at the chosen volume, and closes on stop", async () => {
    const run = radioPlayer();
    const { controller, gates, reports, closed, volumes } = run;

    gates.track.holding = true;
    gates.play.holding = true;
    const pending = controller.playTracks(["a"]);
    controller.tuneRadio("jazz");
    gates.play.release("play");
    gates.track.release("a");
    await pending;
    await settle();
    expect(run.sent.map((call) => call.name)).toEqual(["play"]);
    reports[0]?.("error");
    expect(controller.getSnapshot().radio?.status).toBe("error");
    await controller.togglePlay();
    reports[1]?.("playing");
    controller.setSleepGain(0.5);
    controller.setVolume(0.6);
    expect(volumes.at(-1)).toBeCloseTo(0.3);
    controller.pauseForSleep();
    controller.setSleepGain(1);
    expect(controller.getSnapshot().radio?.status).toBe("paused");
    await controller.togglePlay();
    expect(volumes.at(-1)).toBe(0.6);
    run.stop();
    expect(controller.tuneRadio("sports")).toBe(false);
    reports[2]?.("playing");
    expect(controller.getSnapshot().radio).toBeNull();
    expect(closed).toEqual(["jazz", "jazz", "jazz"]);
    expect(run.history).toEqual([]);
  });
});

it("saves a paused preview without starting audio or resuming the expired preview", async () => {
  const run = radioPlayer();
  const { controller } = run;

  try {
    controller.tuneRadio("preview");
    await controller.togglePlay();
    expect(controller.tuneRadio("saved", true)).toBe(true);
    expect(controller.getSnapshot().radio).toMatchObject({ stationId: "saved", status: "paused" });
    expect(run.opened).toEqual(["preview"]);
    await controller.togglePlay();
    expect(run.opened).toEqual(["preview", "saved"]);
  } finally {
    run.stop();
  }
});
