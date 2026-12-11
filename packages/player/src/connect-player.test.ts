import { DeviceObservation } from "@lar-media/contracts/diagnostics";
import type { DeviceEventsRequest } from "@lar-media/contracts/diagnostics";
import { describe, expect, it } from "vitest";

import { ConnectPlayer, HEARTBEAT_MS, ServerClock, positionAt } from "./connect-player";
import type {
  ConnectAsk,
  ConnectClock,
  ConnectCommands,
  ConnectItem,
  ConnectOutput,
  ReportedSong,
} from "./connect-player";
import { makeDeviceReporter } from "./device-reports";
import type { DeviceReports } from "./device-reports";
import type { SessionMode } from "./playback-controller";
import { entry, names, queueOf, settle, setup } from "./testing/controller-harness";

const one = entry("a", "1");

const two = entry("b", "2");

interface Reported {
  readonly song: ReportedSong | null;
  readonly applied: number;
}

const song = (id: string) => ({ domain: "music", ref: { type: "track", id } }) as const;

const album = (id: string) => ({ domain: "music", ref: { type: "album", id } }) as const;

interface HeldAlbum {
  readonly answer: () => void;
  readonly fail: () => void;
}

/**
 * A device's controller with Connect running over it: a recording core whose server clock runs
 * `serverAheadMs` ahead of the device, whose queue command answers `playCurrent`, albums it
 * answers, which `albumGate` holds while `holding` is set, a heartbeat the test fires, and
 * `deviceReports` told what it decides.
 */
const connected = (
  options: {
    readonly serverAheadMs?: number;
    readonly playCurrent?: string;
    readonly deviceReports?: DeviceReports | undefined;
  } = {},
) => {
  const run = setup({ playCurrent: options.playCurrent ?? "1" });
  const reports: Array<Reported> = [];

  const albums = new Map<string, ReadonlyArray<string>>([
    ["al", ["c", "d"]],
    ["al2", ["e", "f"]],
  ]);

  const held = new Map<string, HeldAlbum>();

  const albumGate = {
    holding: false,
    /** Answers the album `albumId` held, or every album held. */
    release: (albumId?: string): void => {
      for (const [id, call] of held) {
        if (albumId !== undefined && id !== albumId) continue;
        held.delete(id);
        call.answer();
      }
    },
    fail: (albumId: string): void => {
      const call = held.get(albumId);

      held.delete(albumId);
      call?.fail();
    },
  };

  const beats: Array<{ readonly ms: number; readonly fire: () => void }> = [];

  const clock: ConnectClock = {
    now: () => run.clock.now,
    every: (ms, fire) => {
      const beat = { ms, fire };

      beats.push(beat);

      return () => {
        beats.splice(beats.indexOf(beat), 1);
      };
    },
  };

  const outputs: Array<ConnectOutput> = [];

  const commands: ConnectCommands = {
    report: async (reported, applied, output) => {
      reports.push({ song: reported, applied });
      outputs.push(output);

      return run.clock.now + (options.serverAheadMs ?? 0);
    },
    albumTracks: async (albumId) => {
      if (albumGate.holding) {
        await new Promise<void>((resolve, reject) => {
          held.set(albumId, {
            answer: resolve,
            fail: () => {
              reject(new Error("The album's songs failed"));
            },
          });
        });
      }

      return albums.get(albumId) ?? [];
    },
  };

  const connect = new ConnectPlayer(run.controller, commands, clock, options.deviceReports);
  const stop = connect.start();

  return { ...run, connect, reports, outputs, albumGate, beats, stopConnect: stop };
};

const ask = (revision: number, asked: ConnectAsk) => ({ revision, ask: asked });

const last = (reports: ReadonlyArray<Reported>): Reported | undefined => reports.at(-1);

/** Plays A from the queue [A, B] on the device and lets everything settle. */
const playing = async (run: ReturnType<typeof connected>) => {
  await run.controller.playTracks(["a", "b"], 0);
  run.controller.sync(queueOf([one, two], "1"));
  await settle();
};

describe("PlaybackController for Connect", () => {
  it("follows the queue moving elsewhere while paused by loading the new song paused", async () => {
    const run = connected();

    await playing(run);
    await run.controller.togglePlay();
    run.controller.sync(queueOf([one, two], "2"));
    await settle();

    expect(run.controller.playingHere()).toMatchObject({ trackId: "b", playing: false });
    expect(run.controller.getSnapshot().engineStatus).toBe("paused");
  });

  it("shows a song the queue moved on to from its start once it let go of its own", async () => {
    const run = connected();

    await playing(run);
    run.engine().emit({ type: "time", positionMs: 50_000 });
    run.controller.release();
    run.controller.sync(queueOf([one, two], "2"));
    await settle();

    expect(run.controller.playingHere()).toBeNull();
    expect(run.controller.positionMs()).toBe(0);
  });

  it("does not start a play whose queue answers after Connect moved playback away", async () => {
    const run = connected();

    run.gates.play.holding = true;
    const started = run.controller.playTracks(["a", "b"], 0);
    await settle();
    run.controller.release();
    run.gates.play.release("play");
    await started;
    run.controller.sync(queueOf([one, two], "1"));
    await settle();

    expect(run.record.loads).toHaveLength(0);
    expect(run.controller.playingHere()).toBeNull();
  });
});

describe("ConnectPlayer", () => {
  it("names where its sound goes in every report, and reports at once when that changes", async () => {
    const run = connected();

    await playing(run);
    expect(run.outputs.at(-1)).toStrictEqual({ kind: "local" });

    const before = run.reports.length;

    run.connect.setOutput({ kind: "cast", receiver: "Living Room TV" });
    run.connect.setOutput({ kind: "cast", receiver: "Living Room TV" });

    expect(run.reports).toHaveLength(before + 1);
    expect(run.outputs.at(-1)).toStrictEqual({ kind: "cast", receiver: "Living Room TV" });

    run.controller.castTo(run.receiver("Living Room TV"));
    await settle();
    run.beats[0]?.fire();

    expect(run.outputs.at(-1)).toStrictEqual({ kind: "cast", receiver: "Living Room TV" });
    expect(last(run.reports)?.song).toMatchObject({ trackId: "a", playing: true });
    run.stopConnect();
  });

  it("reports at start, on each change, and on the heartbeat, but not as the song plays on", async () => {
    const run = connected();

    expect(run.reports).toStrictEqual([{ song: null, applied: 0 }]);
    expect(run.beats.map((beat) => beat.ms)).toStrictEqual([HEARTBEAT_MS]);

    await playing(run);
    const afterPlay = run.reports.length;

    expect(last(run.reports)?.song).toMatchObject({ trackId: "a", playing: true });

    run.engine().emit({ type: "time", positionMs: 1000 });
    run.engine().emit({ type: "time", positionMs: 2000 });

    expect(run.reports).toHaveLength(afterPlay);

    run.beats[0]?.fire();

    expect(run.reports).toHaveLength(afterPlay + 1);
    expect(last(run.reports)?.song).toMatchObject({ positionMs: 2000 });

    run.controller.seek(90_000);

    expect(last(run.reports)?.song).toMatchObject({ trackId: "a", positionMs: 90_000 });

    await run.controller.togglePlay();

    expect(last(run.reports)?.song).toMatchObject({ trackId: "a", playing: false });
  });

  it("stops reporting once stopped", async () => {
    const run = connected();

    run.stopConnect();
    await playing(run);

    expect(run.reports).toHaveLength(1);
    expect(run.beats).toHaveLength(0);
  });

  it("pauses the song a transport names and reports the request applied", async () => {
    const run = connected();

    await playing(run);
    run.engine().emit({ type: "time", positionMs: 10_000 });
    const at = run.clock.now;

    run.connect.take(
      ask(1, { kind: "transport", item: song("a"), playing: false, positionMs: 10_100, at }),
    );
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("paused");
    expect(run.record.seeks).toHaveLength(0);
    expect(last(run.reports)).toMatchObject({ song: { playing: false }, applied: 1 });
  });

  it("drops a transport for a song that no longer plays here, and still settles it", async () => {
    const run = connected();

    await playing(run);
    run.connect.take(
      ask(2, {
        kind: "transport",
        item: song("b"),
        playing: false,
        positionMs: 0,
        at: run.clock.now,
      }),
    );
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
    expect(last(run.reports)).toMatchObject({ song: { trackId: "a", playing: true }, applied: 2 });
  });

  it("seeks where a transport asks when the song is more than a quarter second away", async () => {
    const run = connected();

    await playing(run);
    run.connect.take(
      ask(1, {
        kind: "transport",
        item: song("a"),
        playing: true,
        positionMs: 120_000,
        at: run.clock.now,
      }),
    );
    await settle();

    expect(run.record.seeks).toStrictEqual([120_000]);
    expect(last(run.reports)).toMatchObject({ song: { positionMs: 120_000 }, applied: 1 });
  });

  it("applies each request once, and none it already handled", async () => {
    const run = connected();

    await playing(run);

    const pause = ask(3, {
      kind: "transport",
      item: song("a"),
      playing: false,
      positionMs: 0,
      at: run.clock.now,
    });

    run.connect.take(pause);
    await settle();
    await run.controller.togglePlay();
    run.connect.take(pause);
    run.connect.take(ask(2, { kind: "stop", at: run.clock.now }));
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");
  });

  it("lets go of the song on a stop and reports playing nothing", async () => {
    const run = connected();

    await playing(run);
    run.engine().emit({ type: "time", positionMs: 50_000 });
    run.connect.take(ask(4, { kind: "stop", at: run.clock.now }));
    await settle();

    expect(run.controller.playingHere()).toBeNull();
    expect(run.controller.getSnapshot()).toMatchObject({ engineStatus: "idle", current: "1" });
    expect(last(run.reports)).toStrictEqual({ song: null, applied: 4 });
  });

  it("plays the queue's current song from where it stood on a load of it, keeping the queue", async () => {
    const run = connected();

    run.controller.sync(queueOf([one, two], "1"));
    run.connect.take(
      ask(5, {
        kind: "load",
        item: song("a"),
        playing: true,
        positionMs: 60_000,
        at: run.clock.now,
        loadRevision: 5,
      }),
    );
    await settle();

    expect(names(run.sent)).not.toContain("play:a,0");
    expect(run.record.loads.map((load) => load.startMs)).toStrictEqual([60_000]);
    expect(last(run.reports)).toMatchObject({
      song: { trackId: "a", playing: true, positionMs: 60_000 },
      applied: 5,
    });
  });

  it("replaces the queue with a song the queue does not play", async () => {
    const run = connected();

    run.controller.sync(queueOf([one, two], "1"));
    run.connect.take(
      ask(1, {
        kind: "load",
        item: song("z"),
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 1,
      }),
    );
    await settle();

    expect(names(run.sent)).toContain("play:z,0");
  });

  it("starts an album load with the pause a controller sent while its songs loaded", async () => {
    const run = connected();
    const loaded = { kind: "load", item: album("al"), positionMs: 0, loadRevision: 6 } as const;

    run.albumGate.holding = true;
    run.connect.take(ask(6, { ...loaded, playing: true, at: run.clock.now }));
    await settle();
    run.connect.take(ask(7, { ...loaded, playing: false, positionMs: 4000, at: run.clock.now }));
    await settle();

    expect(last(run.reports)).toMatchObject({ applied: 0 });

    run.albumGate.release();
    await settle();

    expect(names(run.sent)[0]).toBe("play:c,d,0");
    expect(run.record.loads.map((load) => load.startMs)).toStrictEqual([4000]);
    expect(run.controller.playingHere()).toMatchObject({ trackId: "c", playing: false });
    expect(last(run.reports)).toMatchObject({ song: { trackId: "c", playing: false }, applied: 7 });
  });

  it("drops an album load that a newer request replaced while its songs loaded", async () => {
    const run = connected();

    await playing(run);
    run.albumGate.holding = true;
    run.connect.take(
      ask(8, {
        kind: "load",
        item: album("al"),
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 8,
      }),
    );
    await settle();
    run.connect.take(
      ask(9, {
        kind: "transport",
        item: song("a"),
        playing: false,
        positionMs: 0,
        at: run.clock.now,
      }),
    );
    await settle();
    run.albumGate.release();
    await settle();

    expect(names(run.sent)).not.toContain("play:c,d,0");
    expect(run.controller.playingHere()).toMatchObject({ trackId: "a", playing: false });
    expect(last(run.reports)).toMatchObject({ applied: 9 });
  });

  it("drops an album load the listener paused through the system media controls, and settles it", async () => {
    const run = connected();

    await playing(run);
    run.albumGate.holding = true;
    run.connect.take(
      ask(8, {
        kind: "load",
        item: album("al"),
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 8,
      }),
    );
    await settle();
    run.systemControls.handlers?.pause();
    await settle();

    expect(last(run.reports)).toMatchObject({ applied: 8 });

    run.albumGate.release();
    await settle();

    expect(names(run.sent)).not.toContain("play:c,d,0");
    expect(run.controller.playingHere()).toMatchObject({ trackId: "a", playing: false });
  });

  it("drops an album load the listener skipped past through the system media controls", async () => {
    const run = connected();

    await playing(run);
    run.albumGate.holding = true;
    run.connect.take(
      ask(8, {
        kind: "load",
        item: album("al"),
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 8,
      }),
    );
    await settle();
    run.systemControls.handlers?.next();
    await settle();

    expect(last(run.reports)).toMatchObject({ applied: 8 });

    run.albumGate.release();
    await settle();

    expect(names(run.sent)).not.toContain("play:c,d,0");
    expect(names(run.sent)).toContain("jump:2");
  });

  it("drops an album load the listener paused through the controller from any screen or shortcut", async () => {
    const run = connected();

    await playing(run);
    run.albumGate.holding = true;
    run.connect.take(
      ask(8, {
        kind: "load",
        item: album("al"),
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 8,
      }),
    );
    await settle();
    await run.controller.togglePlay();
    run.albumGate.release();
    await settle();

    expect(names(run.sent)).not.toContain("play:c,d,0");
    expect(run.controller.playingHere()).toMatchObject({ trackId: "a", playing: false });
    expect(last(run.reports)).toMatchObject({ applied: 8 });
  });

  it("drops an album load paused by the system media controls after the output paused itself, as a phone's lock screen does", async () => {
    const run = connected();

    await playing(run);
    run.albumGate.holding = true;
    run.connect.take(
      ask(8, {
        kind: "load",
        item: album("al"),
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 8,
      }),
    );
    await settle();
    run.engine().emit({ type: "paused" });
    run.systemControls.handlers?.pause();

    expect(last(run.reports)).toMatchObject({ song: { trackId: "a", playing: false }, applied: 8 });

    run.albumGate.release();
    await settle();

    expect(names(run.sent)).not.toContain("play:c,d,0");
    expect(run.controller.playingHere()).toMatchObject({ trackId: "a", playing: false });
  });

  it("drops an album load played by the system media controls after the output played itself", async () => {
    const run = connected();

    await playing(run);
    await run.controller.togglePlay();
    run.albumGate.holding = true;
    run.connect.take(
      ask(8, {
        kind: "load",
        item: album("al"),
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 8,
      }),
    );
    await settle();
    run.engine().emit({ type: "playing" });
    run.systemControls.handlers?.play();
    run.albumGate.release();
    await settle();

    expect(names(run.sent)).not.toContain("play:c,d,0");
    expect(run.controller.playingHere()).toMatchObject({ trackId: "a", playing: true });
    expect(last(run.reports)).toMatchObject({ song: { trackId: "a", playing: true }, applied: 8 });
  });

  it("takes a system pause while the next song's ticket is out as the listener's for that song", async () => {
    const run = connected();

    await playing(run);
    run.gates.start.holding = true;
    run.controller.sync(queueOf([one, two], "2"));
    await settle();
    run.engine().emit({ type: "paused" });
    run.systemControls.handlers?.pause();
    run.gates.start.release("b");
    await settle();

    expect(run.controller.playingHere()).toMatchObject({ trackId: "b", playing: false });
    expect(last(run.reports)).toMatchObject({ song: { trackId: "b", playing: false } });
  });

  it("settles a load of another domain's item without playing it", async () => {
    const run = connected();

    run.connect.take(
      ask(1, {
        kind: "load",
        item: { domain: "movies", ref: { type: "title", id: "t1" } },
        playing: true,
        positionMs: 0,
        at: run.clock.now,
        loadRevision: 1,
      }),
    );
    await settle();

    expect(run.record.loads).toHaveLength(0);
    expect(last(run.reports)).toMatchObject({ song: null, applied: 1 });
  });

  it("works out a request's position on the server's clock", async () => {
    const run = connected({ serverAheadMs: 5000 });

    await playing(run);
    await settle();
    const serverNow = run.connect.serverNow();

    expect(serverNow).toBe(run.clock.now + 5000);

    run.connect.take(
      ask(1, {
        kind: "transport",
        item: song("a"),
        playing: true,
        positionMs: 10_000,
        at: serverNow - 2000,
      }),
    );
    await settle();

    expect(run.record.seeks).toStrictEqual([12_000]);
  });
});

const loadOf = (item: ConnectItem, loadRevision: number, at: number) =>
  ({ kind: "load", item, playing: true, positionMs: 0, at, loadRevision }) as const;

describe("ConnectPlayer, against what is current when a request or a step of a load applies", () => {
  it("lets a failure reach only the load it belongs to, so a newer load still plays", async () => {
    const run = connected();

    run.albumGate.holding = true;
    run.connect.take(ask(1, loadOf(album("al"), 1, run.clock.now)));
    await settle();
    run.connect.take(ask(2, loadOf(album("al2"), 2, run.clock.now)));
    await settle();
    run.albumGate.fail("al");
    await settle();
    run.albumGate.release("al2");
    await settle();

    expect(names(run.sent)[0]).toBe("play:e,f,0");
    expect(run.controller.playingHere()).toMatchObject({ trackId: "e", playing: true });
    expect(last(run.reports)).toMatchObject({ song: { trackId: "e" }, applied: 2 });
  });

  it("settles the newest ask of a load whose album failed, and plays nothing", async () => {
    const run = connected();
    const loaded = loadOf(album("al"), 1, run.clock.now);

    run.albumGate.holding = true;
    run.connect.take(ask(1, loaded));
    await settle();
    run.connect.take(ask(2, { ...loaded, playing: false }));
    await settle();
    run.albumGate.fail("al");
    await settle();

    expect(names(run.sent)).toStrictEqual([]);
    expect(last(run.reports)).toStrictEqual({ song: null, applied: 2 });
  });

  it("reports an album's first song while it is on its way here, and starts it as a pause sent meanwhile asks", async () => {
    const run = connected();
    const loaded = loadOf(album("al"), 1, run.clock.now);

    run.gates.start.holding = true;
    run.connect.take(ask(1, loaded));
    await settle();

    expect(run.record.loads).toHaveLength(0);
    expect(last(run.reports)).toStrictEqual({
      song: { trackId: "c", playing: true, positionMs: 0 },
      applied: 1,
    });

    run.connect.take(ask(2, { ...loaded, playing: false, positionMs: 3000 }));
    await settle();
    run.gates.start.release("c");
    await settle();

    expect(run.record.loads.map((load) => load.startMs)).toStrictEqual([3000]);
    expect(run.controller.playingHere()).toMatchObject({ trackId: "c", playing: false });
    expect(last(run.reports)).toMatchObject({ song: { trackId: "c", playing: false }, applied: 2 });
  });

  it("pauses an album's first song on its way here when a transport names it", async () => {
    const run = connected();

    run.gates.start.holding = true;
    run.connect.take(ask(1, loadOf(album("al"), 1, run.clock.now)));
    await settle();
    run.connect.take(
      ask(2, {
        kind: "transport",
        item: song("c"),
        playing: false,
        positionMs: 0,
        at: run.clock.now,
      }),
    );
    await settle();
    run.gates.start.release("c");
    await settle();

    expect(run.controller.playingHere()).toMatchObject({ trackId: "c", playing: false });
    expect(run.controller.getSnapshot().engineStatus).toBe("paused");
  });

  it("starts an album load as a pause sent while its queue was written asks", async () => {
    const run = connected();
    const loaded = loadOf(album("al"), 1, run.clock.now);

    run.gates.play.holding = true;
    run.connect.take(ask(1, loaded));
    await settle();
    run.connect.take(ask(2, { ...loaded, playing: false, positionMs: 4000 }));
    await settle();
    run.gates.play.release("play");
    await settle();

    expect(run.record.loads.map((load) => load.startMs)).toStrictEqual([4000]);
    expect(run.controller.playingHere()).toMatchObject({ trackId: "c", playing: false });
    expect(last(run.reports)).toMatchObject({ song: { trackId: "c", playing: false }, applied: 2 });
  });

  it("starts a load it dropped when it stopped once it starts again, and only once", async () => {
    const run = connected();
    const loaded = loadOf(album("al"), 1, run.clock.now);

    run.albumGate.holding = true;
    run.connect.take(ask(1, loaded));
    await settle();
    run.stopConnect();
    run.albumGate.holding = false;
    const stopAgain = run.connect.start();

    run.connect.take(ask(1, loaded));
    await settle();
    run.albumGate.release("al");
    await settle();

    expect(names(run.sent).filter((name) => name.startsWith("play:"))).toStrictEqual([
      "play:c,d,0",
    ]);
    expect(last(run.reports)).toMatchObject({ song: { trackId: "c" }, applied: 1 });

    stopAgain();
  });

  it("keeps moot a load a tap made moot before this tab led, when it is asked again", async () => {
    const run = connected();
    const loaded = loadOf(album("al"), 7, run.clock.now);

    run.stopConnect();
    run.connect.take(ask(7, loaded));
    run.connect.supersede();
    await run.controller.playTracks(["a", "b"], 0);
    run.controller.sync(queueOf([one, two], "1"));
    const stopAgain = run.connect.start();

    run.connect.take(ask(8, { ...loaded, playing: false }));
    await settle();

    expect(names(run.sent).filter((name) => name.startsWith("play:"))).toStrictEqual([
      "play:a,b,0",
    ]);
    expect(run.controller.playingHere()).toMatchObject({ trackId: "a", playing: true });
    expect(last(run.reports)).toMatchObject({ applied: 8 });

    stopAgain();
  });

  it("applies a request the core showed before it started, once it starts", async () => {
    const run = connected();

    await playing(run);
    run.stopConnect();
    run.connect.take(
      ask(3, {
        kind: "transport",
        item: song("a"),
        playing: false,
        positionMs: 0,
        at: run.clock.now,
      }),
    );
    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("playing");

    const stopAgain = run.connect.start();

    await settle();

    expect(run.controller.getSnapshot().engineStatus).toBe("paused");
    expect(last(run.reports)).toMatchObject({ song: { trackId: "a", playing: false }, applied: 3 });

    stopAgain();
  });

  it("drops a play, pause, or seek of a load whose song the listener moved on from here", async () => {
    const run = connected();
    const loaded = loadOf(song("a"), 1, run.clock.now);

    run.controller.sync(queueOf([one, two], "1"));
    run.connect.take(ask(1, loaded));
    await settle();
    run.connect.supersede();
    await run.controller.jump("2");
    await settle();
    run.connect.take(ask(2, { ...loaded, playing: false, positionMs: 45_000 }));
    await settle();

    expect(run.controller.playingHere()).toMatchObject({
      trackId: "b",
      playing: true,
      positionMs: 0,
    });
    expect(run.record.seeks).toHaveLength(0);
    expect(last(run.reports)).toMatchObject({ song: { trackId: "b", playing: true }, applied: 2 });
  });

  it("plays a loaded song once the whole listing leaves out the entry the queue plays, and keeps waiting while its pages load", async () => {
    const run = connected({ playCurrent: "z1" });

    run.connect.take(ask(1, loadOf(song("z"), 1, run.clock.now)));
    run.controller.sync(queueOf([one, two], "9", { complete: false }));
    await settle();

    expect(names(run.sent)).toStrictEqual([]);
    expect(last(run.reports)).toStrictEqual({ song: null, applied: 0 });

    // The core leaves entry 9 out of the listing: the listener may no longer play its song.
    run.controller.sync(queueOf([one, two], "9"));
    await settle();

    expect(names(run.sent).filter((name) => name.startsWith("play:"))).toStrictEqual(["play:z,0"]);
    expect(run.controller.playingHere()).toMatchObject({
      trackId: "z",
      itemId: "z1",
      playing: true,
    });
    expect(last(run.reports)).toMatchObject({ song: { trackId: "z" }, applied: 1 });
  });

  it("never starts a load the core settled while this device was away, once its queue arrives", async () => {
    const run = connected();

    run.connect.take(ask(1, { ...loadOf(song("a"), 1, run.clock.now), positionMs: 60_000 }));
    await settle();
    // Back after 30 seconds without reporting: the core settled every request made before.
    run.connect.take(null);
    run.controller.sync(queueOf([one, two], "1"));
    await settle();

    expect(run.record.loads).toHaveLength(0);
    expect(names(run.sent)).toStrictEqual([]);
    expect(run.controller.playingHere()).toBeNull();
  });

  it("writes no queue for an album load the core settled while its songs loaded", async () => {
    const run = connected();

    run.albumGate.holding = true;
    run.connect.take(ask(1, loadOf(album("al"), 1, run.clock.now)));
    await settle();
    run.connect.take(null);
    run.albumGate.release("al");
    await settle();

    expect(names(run.sent)).toStrictEqual([]);
    expect(run.controller.playingHere()).toBeNull();
  });

  it("pauses an album's first song where a pause asks when the new queue loaded it before its write answered", async () => {
    const run = connected({ playCurrent: "new" });
    const loaded = loadOf(album("al"), 1, run.clock.now);

    run.gates.play.holding = true;
    run.connect.take(ask(1, loaded));
    await settle();
    run.connect.take(ask(2, { ...loaded, playing: false, positionMs: 4000 }));
    await settle();
    // Convex can show a mutation's writes to its subscriptions before it answers the mutation.
    run.controller.sync(queueOf([entry("c", "new"), entry("d", "new2")], "new"));
    await settle();
    run.gates.play.release("play");
    await settle();

    expect(run.engine().samplePlayback()).toStrictEqual({ positionMs: 4000, playing: false });
    expect(run.controller.playingHere()).toMatchObject({
      trackId: "c",
      playing: false,
      positionMs: 4000,
    });
    expect(last(run.reports)).toMatchObject({
      song: { trackId: "c", playing: false, positionMs: 4000 },
      applied: 2,
    });
  });

  it("never lands a move that waited for the queue once a newer request replaced it", async () => {
    const run = connected();

    run.connect.take(ask(1, loadOf(song("a"), 1, run.clock.now)));
    run.connect.take(ask(2, { kind: "stop", at: run.clock.now }));
    run.controller.sync(queueOf([one, two], "1"));
    await settle();

    expect(run.record.loads).toHaveLength(0);
    expect(names(run.sent)).toStrictEqual([]);
    expect(last(run.reports)).toStrictEqual({ song: null, applied: 2 });
  });
});

/** A group session as the controller follows it: on its first song from the start, playing. */
const sessionMode: SessionMode = {
  startAt: () => ({ positionMs: 0, playing: true }),
  controls: {
    play: () => {},
    pause: () => {},
    next: () => {},
    previous: () => {},
    seekTo: () => {},
  },
};

const jammed = entry("s", "s1");

/** Makes the device follow a group session that plays S, and lets S load. */
const follow = async (run: ReturnType<typeof connected>) => {
  run.controller.followSession(sessionMode);
  run.controller.sync(queueOf([jammed], "s1"));
  await settle();
};

describe("ConnectPlayer on a device that follows a group session", () => {
  it("settles every request at once and applies none, so the session's song plays on", async () => {
    const run = connected();

    await playing(run);
    await follow(run);
    const sent = run.sent.length;
    const at = run.clock.now;

    run.connect.take(
      ask(1, { kind: "transport", item: song("s"), playing: false, positionMs: 50_000, at }),
    );

    run.connect.take(
      ask(2, {
        kind: "load",
        item: song("b"),
        loadRevision: 1,
        playing: true,
        positionMs: 0,
        at,
      }),
    );

    run.connect.take(ask(3, { kind: "stop", at }));
    await settle();

    expect(run.controller.playingHere()).toMatchObject({
      itemId: "s1",
      trackId: "s",
      playing: true,
    });
    expect(run.record.seeks).toHaveLength(0);
    expect(names(run.sent.slice(sent))).toStrictEqual([]);
    expect(last(run.reports)).toMatchObject({ song: { trackId: "s" }, applied: 3 });
  });

  it("drops a load still waiting for the queue once the device follows a group session", async () => {
    const run = connected();

    // Without a queue yet, a load of a song waits to tell a move from a new queue.
    run.connect.take(
      ask(1, {
        kind: "load",
        item: song("b"),
        loadRevision: 1,
        playing: true,
        positionMs: 0,
        at: run.clock.now,
      }),
    );

    await settle();
    expect(last(run.reports)?.applied).toBe(0);

    await follow(run);
    expect(last(run.reports)?.applied).toBe(1);

    // Back on the listener's own queue, the dropped load never starts.
    run.controller.followSession(null);
    run.controller.sync(queueOf([one, two], "1"));
    await settle();

    expect(run.sent.filter((call) => call.name === "play")).toStrictEqual([]);
    expect(run.controller.playingHere()).toBeNull();
  });

  it("plays nothing from a new queue whose answer comes once the device follows a group session", async () => {
    const run = connected();

    run.gates.play.holding = true;
    const played = run.controller.playTracks(["a", "b"], 0);

    await follow(run);
    run.gates.play.release("play");
    await played;
    await settle();

    expect(run.controller.playingHere()).toMatchObject({ itemId: "s1", trackId: "s" });
    expect(run.sent.filter((call) => call.name === "jump")).toStrictEqual([]);
  });

  it("keeps the session's song when another of the listener's devices plays", async () => {
    const run = connected();

    await follow(run);
    run.controller.release();
    await settle();

    expect(run.controller.playingHere()).toMatchObject({ itemId: "s1", playing: true });
  });

  it("never counts a seek the session's follower makes as the listener's action", async () => {
    const run = connected();
    let acted = 0;

    await follow(run);

    run.controller.onListenerAction(() => {
      acted += 1;
    });

    run.controller.followerPlayer("s1").seek(30_000);

    expect(acted).toBe(0);
    expect(run.record.seeks).toContain(30_000);
  });
});

/** Device reports that record what they are told. */
const told = () => {
  const lines: Array<DeviceObservation> = [];

  return { lines, reports: { report: (event: DeviceObservation) => lines.push(event) } };
};

/** Each request line as `<revision> <ask> <outcome>`, each superseded line, and any other line. */
const outcomes = (lines: ReadonlyArray<DeviceObservation>): ReadonlyArray<string> =>
  lines.map((line) =>
    DeviceObservation.matchOrElse(
      line,
      {
        ConnectRequest: (request) =>
          `${String(request.revision)} ${request.ask} ${request.outcome}`,
        ConnectSuperseded: (superseded) =>
          `superseded ${String(superseded.requests)} up to ${String(superseded.revision)}`,
      },
      () => "other",
    ),
  );

/**
 * What a run decides with `deviceReports`, over requests that make every note of its trail: two
 * seen while another tab spoke, a held album load and a newer one, a song that does not play here,
 * a stale request, and a tap that made one moot.
 */
const decisions = async (deviceReports?: DeviceReports) => {
  const run = connected({ deviceReports });
  const loaded = loadOf(album("al"), 3, run.clock.now);
  const at = run.clock.now;

  const transport = (item: ConnectItem, plays: boolean): ConnectAsk => ({
    kind: "transport",
    item,
    playing: plays,
    positionMs: 0,
    at,
  });

  await playing(run);
  run.stopConnect();
  run.connect.take(ask(1, transport(song("a"), false)));
  run.connect.take(ask(2, transport(song("a"), true)));
  run.connect.start();
  await settle();
  run.albumGate.holding = true;
  run.connect.take(ask(3, loaded));
  await settle();
  run.connect.take(ask(4, { ...loaded, playing: false }));
  run.albumGate.release();
  await settle();
  run.connect.take(ask(5, transport(song("c"), true)));
  run.connect.take(ask(7, { kind: "stop", at }));
  run.connect.take(ask(6, { kind: "stop", at }));
  const stop = run.connect.start();

  stop();
  run.connect.take(ask(8, transport(song("a"), true)));
  run.connect.supersede();
  run.connect.start();
  await settle();

  return { reports: run.reports, sent: names(run.sent), here: run.controller.playingHere() };
};

describe("ConnectPlayer's device reports", () => {
  it("tell each request's outcome once, how late it reached the device, and how long it waited", async () => {
    const { lines, reports } = told();
    const run = connected({ serverAheadMs: 5000, deviceReports: reports });

    await playing(run);
    const at = run.connect.serverNow() - 1500;
    const pause = ask(1, { kind: "transport", item: song("a"), playing: false, positionMs: 0, at });

    run.connect.take(pause);
    run.connect.take(pause);
    run.connect.take(
      ask(2, { kind: "transport", item: song("b"), playing: true, positionMs: 0, at }),
    );
    run.connect.take(ask(3, { kind: "stop", at }));
    run.connect.take(
      ask(4, { kind: "transport", item: song("a"), playing: true, positionMs: 0, at }),
    );
    // A request that reaches the device after a later one, as a late answer would.
    run.connect.take(ask(6, { kind: "stop", at }));
    run.connect.take(ask(5, { kind: "stop", at }));
    await settle();

    expect(outcomes(lines)).toStrictEqual([
      "1 transport applied",
      "2 transport other-song",
      "3 stop applied",
      "4 transport nothing-playing",
      "6 stop applied",
      "5 stop stale",
    ]);
    expect(lines[0]).toStrictEqual(
      DeviceObservation.cases.ConnectRequest.make({
        revision: 1,
        ask: "transport",
        outcome: "applied",
        lagMs: 1500,
        heldMs: 0,
      }),
    );
  });

  it("say a request's lag is unknown until a report measured the server's clock", () => {
    const { lines, reports } = told();
    const run = connected({ serverAheadMs: 5000, deviceReports: reports });

    run.connect.take(ask(1, { kind: "stop", at: run.clock.now }));

    expect(lines).toMatchObject([{ _tag: "ConnectRequest", outcome: "applied", lagMs: null }]);
  });

  it("tell how long a load waited for its album, and the ask a newer one replaced", async () => {
    const { lines, reports } = told();
    const run = connected({ deviceReports: reports });
    const loaded = loadOf(album("al"), 1, run.clock.now);

    run.albumGate.holding = true;
    run.connect.take(ask(1, loaded));
    await settle();
    run.connect.take(ask(2, { ...loaded, playing: false }));
    await settle();
    run.clock.now += 2500;
    run.albumGate.fail("al");
    await settle();

    expect(outcomes(lines)).toStrictEqual(["1 load load-replaced", "2 load album-fetch-failed"]);
    expect(lines[1]).toMatchObject({ heldMs: 2500 });
  });

  it("tell a queue write that failed, a load the core settled, and a play of a load moved on from", async () => {
    const { lines, reports } = told();
    const run = connected({ deviceReports: reports });

    run.gates.play.holding = true;
    run.connect.take(ask(1, loadOf(song("c"), 1, run.clock.now)));
    run.controller.sync(queueOf([one, two], "1"));
    await settle();
    run.gates.play.fail("play", "The core is away");
    await settle();

    run.gates.play.holding = false;
    run.connect.take(ask(2, loadOf(song("d"), 2, run.clock.now)));
    run.connect.take(null);

    const moved = loadOf(song("a"), 3, run.clock.now);

    run.connect.take(ask(3, moved));
    await settle();
    run.connect.supersede();
    await run.controller.jump("2");
    await settle();
    run.connect.take(ask(4, { ...moved, playing: false }));
    await settle();

    expect(outcomes(lines)).toStrictEqual([
      "1 load queue-write-failed",
      "2 load core-settled",
      "3 load applied",
      "4 load load-gone",
    ]);
  });

  it("count the requests a tap here made moot, and tell the first a tab saw while another spoke", async () => {
    const { lines, reports } = told();
    const run = connected({ deviceReports: reports });
    const loaded = loadOf(album("al"), 7, run.clock.now);

    run.stopConnect();
    run.connect.take(ask(7, loaded));
    run.connect.take(ask(8, { ...loaded, playing: false }));
    run.connect.take(ask(8, { ...loaded, playing: false }));
    run.connect.supersede();
    run.connect.supersede();

    expect(outcomes(lines)).toStrictEqual(["7 load not-leading", "superseded 2 up to 8"]);
  });

  it("tell one request a tab saw while another spoke each time it stops speaking, and what it did with the rest", () => {
    const { lines, reports } = told();
    const run = connected({ deviceReports: reports });
    const stopAsk = (revision: number) => ask(revision, { kind: "stop", at: run.clock.now });

    run.stopConnect();
    run.connect.take(stopAsk(1));
    run.connect.take(stopAsk(2));
    run.connect.take(stopAsk(3));
    const stop = run.connect.start();

    run.connect.take(stopAsk(4));
    stop();
    run.connect.take(stopAsk(5));
    run.connect.take(stopAsk(6));

    expect(outcomes(lines)).toStrictEqual([
      "1 stop not-leading",
      "3 stop applied",
      "4 stop applied",
      "5 stop not-leading",
    ]);
  });

  it("tell that the group session the device follows settled a request", async () => {
    const { lines, reports } = told();
    const run = connected({ deviceReports: reports });

    await playing(run);
    await follow(run);
    run.connect.take(ask(1, { kind: "stop", at: run.clock.now }));

    expect(outcomes(lines).at(-1)).toBe("1 stop following-jam");
  });

  it("decide just as without reports when every note of the trail throws", async () => {
    const { lines, reports } = told();

    const throwing: DeviceReports = {
      report: () => {
        throw new Error("The reports are broken");
      },
    };

    const plain = await decisions();

    expect(await decisions(reports)).toStrictEqual(plain);
    expect(await decisions(throwing)).toStrictEqual(plain);
    // The run made every note the trail has, so each one threw above.
    expect(outcomes(lines)).toStrictEqual([
      "1 transport not-leading",
      "2 transport applied",
      "3 load load-replaced",
      "4 load applied",
      "5 transport other-song",
      "7 stop applied",
      "6 stop stale",
      "8 transport not-leading",
      "superseded 1 up to 8",
    ]);
  });

  it("settle each request in the turn it came, while the reports never finish sending a line", async () => {
    const sends: Array<DeviceEventsRequest> = [];

    const deviceReports = makeDeviceReporter({
      platform: "web",
      now: () => 0,
      send: (request) => {
        sends.push(request);

        return new Promise(() => undefined);
      },
      loaded: () => null,
    });

    const run = connected({ deviceReports });
    const at = run.clock.now;

    const transport = (id: string, plays: boolean): ConnectAsk => ({
      kind: "transport",
      item: song(id),
      playing: plays,
      positionMs: 0,
      at,
    });

    await playing(run);

    const asks: ReadonlyArray<ConnectAsk> = [
      transport("a", false),
      transport("a", true),
      transport("c", true),
      loadOf(song("a"), 1, at),
      { kind: "stop", at },
    ];

    const settled = asks.map((asked, index) => {
      run.connect.take(ask(index + 1, asked));
      const applied = last(run.reports)?.applied;

      deviceReports.flush();

      return applied;
    });

    expect(settled).toStrictEqual([1, 2, 3, 4, 5]);
    expect(sends).toHaveLength(asks.length);
  });
});

describe("ServerClock", () => {
  it("trusts the sample with the shortest round trip", () => {
    const device = { now: 1000 };
    const clock = new ServerClock(() => device.now);

    clock.sample(0, 400, 10_000);
    clock.sample(500, 520, 10_710);

    expect(clock.now()).toBe(1000 + 10_710 - 510);
  });

  it("reads the device's own clock before any sample", () => {
    const clock = new ServerClock(() => 42);

    expect(clock.now()).toBe(42);
  });
});

describe("positionAt", () => {
  it("moves on from the anchor while playing and holds while paused", () => {
    expect(positionAt({ playing: true, positionMs: 1000, at: 100 }, 600)).toBe(1500);
    expect(positionAt({ playing: false, positionMs: 1000, at: 100 }, 600)).toBe(1000);
    expect(positionAt({ playing: true, positionMs: 1000, at: 600 }, 100)).toBe(1000);
  });
});
