import { createServer } from "node:http";

import type { EngineEvent, EngineSource } from "@lar-media/player/engine";
import { Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FakeOutput } from "./fake-output";
import { NativeEngine } from "./native-engine";

const ListeningAddress = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Int }));

type OffsetAnswer = "audio" | "busy" | "expired" | "empty";

const mediaService = async () => {
  const offsets: Array<OffsetAnswer> = ["audio"];
  const state = { finished: Promise.resolve(), offsets, finishedAsks: 0 };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");

    if (request.headers.range === "bytes=0-0") {
      state.finishedAsks += 1;
      void state.finished.then(() => response.writeHead(206).end("x"));

      return;
    }

    if (url.searchParams.has("start")) {
      const answer = state.offsets.length > 1 ? state.offsets.shift() : state.offsets[0];

      if (answer === "busy") response.writeHead(503, { "Retry-After": "0" }).end();
      else if (answer === "expired") response.writeHead(401).end();
      else if (answer === "empty") response.writeHead(200).end();
      else response.writeHead(200).end("audio");

      return;
    }

    response.writeHead(200).end("audio");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });

  const { port } = ListeningAddress(server.address());

  return {
    state,
    source: (key: string): EngineSource => ({
      key,
      url: `http://127.0.0.1:${port}/media/stream/${key}?p=aac-320&sig=s`,
      durationMs: 200_000,
      finished: false,
    }),
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
};

const settled = () =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });

/** Retries `check` every millisecond, not Vitest's default 50. */
const eventually = (check: () => void) => vi.waitFor(check, { interval: 1 });

const deferred = () => Promise.withResolvers<void>();

const setup = async () => {
  const media = await mediaService();
  const outputs: Array<FakeOutput> = [];
  const events: Array<EngineEvent> = [];

  const engine = new NativeEngine((url) => {
    const output = new FakeOutput(url, `player-${outputs.length + 1}`);

    outputs.push(output);

    return output;
  });

  engine.subscribe((event) => events.push(event));

  const output = (index: number): FakeOutput => {
    const found = outputs[index];

    if (found === undefined) throw new Error(`No player ${index} was opened`);

    return found;
  };

  cleanups.push(() => {
    engine.unload();
    media.close();
  });

  return { engine, media, outputs, output, events };
};

const cleanups: Array<() => void> = [];

const types = (events: ReadonlyArray<EngineEvent>): ReadonlyArray<EngineEvent["type"]> =>
  events.map((event) => event.type);

const lastTime = (events: ReadonlyArray<EngineEvent>): number | null =>
  events.findLast((event) => event.type === "time")?.positionMs ?? null;

describe("NativeEngine", () => {
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  it("plays every stream at the speed it was given, the preloaded next one and later ones too", async () => {
    const { engine, media, output, outputs } = await setup();

    engine.setPlaybackRate(0.95);

    const loaded = engine.load(media.source("a"), 0, true);

    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(outputs).toHaveLength(2));

    expect(outputs.map((opened) => opened.rate)).toEqual([0.95, 0.95]);

    engine.setPlaybackRate(1);

    expect(outputs.map((opened) => opened.rate)).toEqual([1, 1]);
  });

  it("keeps the requested position visible while a live load reopens", async () => {
    const { engine, media, output, outputs } = await setup();
    const positions: Array<number> = [];
    engine.subscribe((event) => {
      if (event.type === "time") positions.push(engine.samplePlayback().positionMs);
    });
    const loaded = engine.load(media.source("a"), 90_000, false);
    output(0).ready(true);
    await eventually(() => expect(outputs).toHaveLength(2));

    expect(positions[0]).toBe(90_000);
    expect(engine.samplePlayback().positionMs).toBe(90_000);
    output(1).ready(true);
    await loaded;
  });

  it("samples a completed load-time seek before its status callback arrives", async () => {
    const { engine, media, output } = await setup();
    const loaded = engine.load(media.source("a"), 90_000, false);
    output(0).reportSeeks = false;
    output(0).ready(false);
    await loaded;

    expect(engine.samplePlayback()).toEqual({ positionMs: 90_000, playing: false });
  });

  it("reads current native output when an old playing status arrives after pause", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(5000);
    engine.pause();
    const before = events.length;

    output(0).notifyPlayingLate();

    expect(types(events.slice(before))).not.toContain("playing");
    expect(lastTime(events)).toBe(5000);
  });

  it("starts a song from the top before its stream opens and reports it playing", async () => {
    const { engine, media, output, events } = await setup();
    const song = media.source("a");

    const loaded = engine.load(song, 0, true);

    expect(output(0)).toMatchObject({ url: song.url, wantsPlay: true });
    output(0).ready(false);
    await loaded;
    output(0).advance(1000);

    expect(types(events)).toContain("playing");
    expect(lastTime(events)).toBe(1000);
  });

  it("opens paused without reporting the pause twice", async () => {
    const { engine, media, output, events } = await setup();

    const loaded = engine.load(media.source("a"), 0, false);
    output(0).ready(false);
    await loaded;
    output(0).pause();

    expect(types(events).filter((type) => type === "paused")).toHaveLength(1);
  });

  it("reports a pause from the lock screen once, and none for its own opening state", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;

    output(0).pause();
    output(0).pause();

    expect(types(events).filter((type) => type === "paused")).toHaveLength(1);
  });

  it("reports a pause it did not ask for, as from the lock screen, only as the player's state", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(5000);
    const before = events.length;

    output(0).pause();
    output(0).play();

    expect(events.slice(before)).toStrictEqual([
      { type: "time", positionMs: 5000 },
      { type: "paused" },
      { type: "playing" },
      { type: "time", positionMs: 5000 },
    ]);
  });

  it("takes a pause in the song's last second for a pause, not the song's end", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);
    output(0).advance(199_500);

    output(0).pause();

    expect(types(events)).not.toContain("advanced");
    expect(types(events)).not.toContain("ended");
    expect(types(events).at(-1)).toBe("paused");
    expect(output(1).wantsPlay).toBe(false);
  });

  it("moves on once the player says it finished, after the pause it reports at the end", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);

    // AVPlayer can stop at the end and report its pause before the status that says it finished.
    output(0).positionMs = output(0).durationMs;
    output(0).pause();
    output(0).finish();

    expect(events).toContainEqual({ type: "advanced", key: "b" });
    expect(output(1).wantsPlay).toBe(true);
  });

  it("leaves the preloaded song paused when it was asked to pause before the player's end report", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);
    output(0).advance(199_990);

    engine.pause();
    output(0).reportEndLate();

    expect(types(events)).not.toContain("advanced");
    expect(types(events).at(-1)).toBe("ended");
    expect(output(1).wantsPlay).toBe(false);
  });

  it("seeks within a finished song without opening it again", async () => {
    const { engine, media, outputs, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;

    engine.seek(60_000);
    await eventually(() => expect(output(0).positionMs).toBe(60_000));

    expect(outputs).toHaveLength(1);
    expect(lastTime(events)).toBe(60_000);
  });

  it("reports the seek target until the seek lands, never the status it left", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(30_000);
    output(0).holdSeeks = true;
    const before = events.length;

    engine.seek(60_000);
    output(0).advance(250);
    await output(0).landSeeksNewestFirst();
    output(0).advance(250);

    const times = events
      .slice(before)
      .flatMap((event) => (event.type === "time" ? [event.positionMs] : []));

    expect(Math.min(...times)).toBe(60_000);
    expect(times.at(-1)).toBe(60_250);
  });

  it("pauses at the seek target while the seek is still landing", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(30_000);
    output(0).holdSeeks = true;

    engine.seek(60_000);
    engine.pause();

    expect(lastTime(events)).toBe(60_000);
  });

  it("lands on the latest of two quick seeks, whichever of the player's seeks lands first", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(30_000);
    output(0).holdSeeks = true;

    engine.seek(60_000);
    const before = events.length;
    engine.seek(90_000);
    await output(0).landSeeksNewestFirst();
    output(0).advance(250);

    const times = events
      .slice(before)
      .flatMap((event) => (event.type === "time" ? [event.positionMs] : []));

    expect(output(0).positionMs).toBe(90_250);
    expect(Math.min(...times)).toBe(90_000);
    expect(times.at(-1)).toBe(90_250);
  });

  it("still lands on a newer seek when the running seek fails", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(30_000);
    output(0).holdSeeks = true;

    engine.seek(60_000);
    const before = events.length;
    engine.seek(90_000);
    await output(0).refuseOldestSeek();
    await output(0).landSeeksNewestFirst();
    output(0).advance(250);

    const times = events
      .slice(before)
      .flatMap((event) => (event.type === "time" ? [event.positionMs] : []));

    expect(output(0).positionMs).toBe(90_250);
    expect(Math.min(...times)).toBe(90_000);
  });

  it("plays on from a seek back that was landing as the song ended, without moving on", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);
    output(0).advance(199_000);
    output(0).holdSeeks = true;

    engine.seek(60_000);
    output(0).finish();
    await output(0).landSeeksNewestFirst();
    output(0).advance(250);

    expect(types(events)).not.toContain("advanced");
    expect(types(events)).not.toContain("ended");
    expect(output(1).wantsPlay).toBe(false);
    expect(output(0).wantsPlay).toBe(true);
    expect(lastTime(events)).toBe(60_250);
  });

  it("plays on from a seek back that landed before the player reported the song's end", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);
    output(0).advance(199_000);

    engine.seek(60_000);
    await settled();
    output(0).reportEndLate();
    output(0).advance(250);

    expect(types(events)).not.toContain("advanced");
    expect(output(1).wantsPlay).toBe(false);
    expect(output(0).wantsPlay).toBe(true);
    expect(lastTime(events)).toBe(60_250);
  });

  it("ends the song when a seek that was landing as it ended lands at its end", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(199_000);
    output(0).holdSeeks = true;

    engine.seek(199_500);
    output(0).finish();
    await output(0).landSeeksNewestFirst();

    expect(types(events).at(-1)).toBe("ended");
  });

  it("seeks in a live song by opening it from the offset, counting time from there", async () => {
    const { engine, media, output, events } = await setup();
    const transcoding = deferred();
    media.state.finished = transcoding.promise;
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(true);
    await loaded;

    engine.seek(90_000);
    await eventually(() => expect(output(1).url).toContain("start=90000"));
    output(1).ready(true);
    await eventually(() => expect(output(1).wantsPlay).toBe(true));
    output(1).advance(500);

    expect(output(0).released).toBe(true);
    expect(lastTime(events)).toBe(90_500);
    transcoding.resolve();
  });

  it("stays paused on a seek after a pause that came while a live seek was opening", async () => {
    const { engine, media, output } = await setup();
    const transcoding = deferred();
    media.state.finished = transcoding.promise;
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(true);
    await loaded;

    engine.seek(60_000);
    await eventually(() => output(1));
    engine.pause();
    output(1).ready(true);
    await settled();

    engine.seek(90_000);
    await eventually(() => output(2));
    output(2).ready(true);
    await settled();

    expect(engine.samplePlayback()).toEqual({ positionMs: 90_000, playing: false });
    transcoding.resolve();
  });

  it("once the song is finished, seeks in a live stream by opening the file and seeking there", async () => {
    const { engine, media, output } = await setup();
    const song = media.source("a");
    const loaded = engine.load(song, 0, true);
    output(0).ready(true);
    await loaded;
    await eventually(() => expect(media.state.finishedAsks).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    engine.seek(90_000);
    await eventually(() => expect(output(1).url).toBe(song.url));
    output(1).ready(false);

    await eventually(() =>
      expect(output(1)).toMatchObject({ positionMs: 90_000, wantsPlay: true }),
    );
  });

  it("lands on the latest of two seeks made as a live stream turns into the finished file", async () => {
    const { engine, media, output } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(true);
    await loaded;
    await eventually(() => expect(media.state.finishedAsks).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));

    engine.seek(75_000);
    await eventually(() => output(1));
    output(1).holdSeeks = true;
    output(1).ready(false);
    await settled();
    engine.seek(90_000);
    await output(1).landSeeksNewestFirst();

    expect(output(1)).toMatchObject({ positionMs: 90_000, wantsPlay: true });
  });

  it("starts a live song part-way from the offset when playback moves here mid-song", async () => {
    const { engine, media, output } = await setup();
    const transcoding = deferred();
    media.state.finished = transcoding.promise;

    const loaded = engine.load(media.source("a"), 45_000, true);
    output(0).ready(true);
    await eventually(() => expect(output(1).url).toContain("start=45000"));
    output(1).ready(true);
    await loaded;

    expect(output(1).wantsPlay).toBe(true);
    transcoding.resolve();
  });

  it("preloads the next song only once the server has finished it", async () => {
    const { engine, media, outputs, output } = await setup();
    const transcoding = deferred();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    media.state.finished = transcoding.promise;

    engine.preload(media.source("b"));
    await eventually(() => expect(media.state.finishedAsks).toBe(2));

    expect(outputs).toHaveLength(1);
    transcoding.resolve();
    await eventually(() => expect(outputs).toHaveLength(2));
    expect(output(1).wantsPlay).toBe(false);
  });

  it("opens and preloads downloaded files at once, asking the media service nothing", async () => {
    const { engine, media, outputs, output } = await setup();
    const downloaded = (key: string): EngineSource => ({ ...media.source(key), finished: true });
    media.state.finished = deferred().promise;
    const loaded = engine.load(downloaded("a"), 0, true);
    output(0).ready(false);
    await loaded;

    engine.preload(downloaded("b"));
    await eventually(() => expect(outputs).toHaveLength(2));

    expect(output(1).url).toBe(downloaded("b").url);
    expect(media.state.finishedAsks).toBe(0);
  });

  it("starts the preloaded song the moment the current one ends", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);

    output(0).finish();

    expect(output(1).wantsPlay).toBe(true);
    expect(events).toContainEqual({ type: "advanced", key: "b" });
    expect(lastTime(events)).toBe(0);
    expect(types(events)).not.toContain("ended");
  });

  it("starts the next song on a new player when its preload failed", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).fail("The network connection was lost.");

    output(0).finish();

    expect(output(1).released).toBe(true);
    expect(output(1).wantsPlay).toBe(false);
    expect(output(2).url).toBe(media.source("b").url);
    expect(output(2).wantsPlay).toBe(true);
    expect(events).toContainEqual({ type: "advanced", key: "b" });
  });

  it("reports the end when nothing is preloaded", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    output(0).advance(200_000);

    output(0).finish();

    expect(types(events).at(-1)).toBe("ended");
    expect(types(events)).not.toContain("paused");
  });

  it("starts the preloaded song when the current player keeps playing past its duration", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);

    output(0).advance(200_000);
    expect(output(1).wantsPlay).toBe(false);
    output(0).advance(8_000);

    expect(events).toContainEqual({ type: "advanced", key: "b" });
    expect(output(1).wantsPlay).toBe(true);
    expect(output(0).released).toBe(true);
  });

  it("stops an overrun and emits one end when nothing is preloaded", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;

    output(0).advance(208_000);
    output(0).finish();

    expect(events.filter((event) => event.type === "ended")).toHaveLength(1);
    expect(output(0).wantsPlay).toBe(false);
    expect(types(events).at(-1)).toBe("ended");
  });

  it("moves on when a live stream plays to the song's end", async () => {
    const { engine, media, outputs, output, events } = await setup();
    const transcoding = deferred();
    media.state.finished = transcoding.promise;
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(true);
    await loaded;
    output(0).advance(199_750);

    output(0).finish();

    expect(types(events).at(-1)).toBe("ended");
    expect(outputs).toHaveLength(1);
    transcoding.resolve();
  });

  it("carries on where a live stream was cut off before the song ended", async () => {
    const { engine, media, output } = await setup();
    const transcoding = deferred();
    media.state.finished = transcoding.promise;
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(true);
    await loaded;
    output(0).advance(30_000);

    output(0).finish();

    await eventually(() => expect(output(1).url).toContain("start=30000"));
    transcoding.resolve();
  });

  it("asks a busy media service again after its Retry-After", async () => {
    const { engine, media, output } = await setup();
    const transcoding = deferred();
    media.state.finished = transcoding.promise;
    media.state.offsets = ["busy", "audio"];
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(true);
    await loaded;

    engine.seek(90_000);
    await eventually(() => expect(output(1).url).toContain("start=90000"));
    output(1).fail("The server is busy");

    await eventually(() => expect(output(2).url).toContain("start=90000"));
    transcoding.resolve();
  });

  it("reports an expired stream when the media service refuses its URL", async () => {
    const { engine, media, output, events } = await setup();
    const transcoding = deferred();
    media.state.finished = transcoding.promise;
    media.state.offsets = ["expired"];
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(true);
    await loaded;

    engine.seek(90_000);
    await eventually(() => expect(output(1).url).toContain("start=90000"));
    output(1).fail("Forbidden");

    await eventually(() =>
      expect(events).toContainEqual(expect.objectContaining({ reason: "expired" })),
    );
    transcoding.resolve();
  });

  it("fails a finished song whose stream fails", async () => {
    const { engine, media, output, events } = await setup();
    const loaded = engine.load(media.source("a"), 0, true);
    output(0).ready(false);
    await loaded;

    output(0).fail("The file is damaged");

    expect(events.at(-1)).toMatchObject({ type: "error", message: "The file is damaged" });
  });

  it("reports a song that fails before loading and can play the next song", async () => {
    const { engine, media, output, events } = await setup();
    const first = engine.load(media.source("a"), 0, true);

    output(0).fail("The stream could not be opened");
    await first;
    expect(events.at(-1)).toMatchObject({
      type: "error",
      reason: "unsupported",
      message: "The stream could not be opened",
    });

    const next = engine.load(media.source("b"), 0, true);

    output(1).ready(false);
    await next;
    expect(output(1).wantsPlay).toBe(true);
  });

  it("shows the song on the lock screen of the player that plays, live while it has no length", async () => {
    const { engine, media, output } = await setup();
    const info = { title: "Song", artist: "Artist", album: "Album", artworkUrl: null };
    engine.setLockScreen(info);
    const transcoding = deferred();
    media.state.finished = transcoding.promise;
    const loaded = engine.load(media.source("a"), 0, true);

    output(0).ready(true);
    await loaded;
    expect(output(0).lockScreen).toStrictEqual({ info, live: true });

    transcoding.resolve();
    engine.preload(media.source("b"));
    await eventually(() => expect(output(1).url).toBe(media.source("b").url));
    output(1).ready(false);
    output(0).advance(199_000);
    output(0).finish();

    expect(output(1).lockScreen).toStrictEqual({ info, live: false });
  });
});
