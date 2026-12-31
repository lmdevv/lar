import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EngineEvent, EngineSource } from "./engine";
import { HtmlAudioEngine } from "./html-audio-engine";
import type { AudioElement } from "./html-audio-engine";

const HAVE_NOTHING = 0;

const HAVE_ENOUGH_DATA = 4;

const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

const unsupported = (message: string): MediaError => ({
  code: MEDIA_ERR_SRC_NOT_SUPPORTED,
  message,
  MEDIA_ERR_ABORTED: 1,
  MEDIA_ERR_NETWORK: 2,
  MEDIA_ERR_DECODE: 3,
  MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
});

/**
 * An audio element that loads and plays at once, and fails the URLs in `failing` the way a
 * browser does: after the load returns, `error` set with an `error` event, and a `play()` called
 * meanwhile rejecting then. A URL is 200 s long unless `lengths` says otherwise.
 */
class StandInAudio extends EventTarget implements AudioElement {
  readyState = HAVE_NOTHING;
  duration = Number.NaN;
  paused = true;
  seeking = false;
  ended = false;
  error: MediaError | null = null;
  currentTime = 0;
  preload: AudioElement["preload"] = "";
  src = "";
  volume = 1;
  playbackRate = 1;
  defaultPlaybackRate = 1;
  readonly #failing: ReadonlySet<string>;
  readonly #lengths: ReadonlyMap<string, number>;
  #failure: Promise<void> | null = null;

  constructor(failing: ReadonlySet<string>, lengths: ReadonlyMap<string, number>) {
    super();
    this.#failing = failing;
    this.#lengths = lengths;
  }

  /** All of it has arrived. */
  get buffered(): TimeRanges {
    return { length: 1, start: () => 0, end: () => this.duration };
  }

  load(): void {
    // As a browser's element does: loading a source resets the speed to its default.
    this.playbackRate = this.defaultPlaybackRate;
    this.paused = true;
    this.ended = false;
    this.currentTime = 0;
    this.error = null;
    this.readyState = HAVE_NOTHING;
    this.#failure = null;

    if (this.src === "") return;

    if (this.#failing.has(this.src)) {
      const error = unsupported(`No audio at ${this.src}`);

      this.#failure = new Promise((resolve) => {
        queueMicrotask(() => {
          this.error = error;
          this.dispatchEvent(new Event("error"));
          resolve();
        });
      });

      return;
    }

    this.readyState = HAVE_ENOUGH_DATA;
    this.duration = this.#lengths.get(this.src) ?? 200;
    this.#later("loadedmetadata");
    this.#later("canplay");
  }

  play(): Promise<void> {
    if (this.#failure !== null && this.error === null) return this.#failure.then(() => this.play());

    if (this.error !== null || this.src === "") {
      return Promise.reject(new DOMException("No supported source", "NotSupportedError"));
    }

    this.paused = false;
    this.dispatchEvent(new Event("playing"));

    return Promise.resolve();
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }

  removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }

  /** Plays to the end of the stream. */
  finish(): void {
    this.paused = true;
    this.ended = true;
    this.dispatchEvent(new Event("pause"));
    this.dispatchEvent(new Event("ended"));
  }

  #later(type: string): void {
    queueMicrotask(() => {
      this.dispatchEvent(new Event(type));
    });
  }
}

const source = (key: string): EngineSource => ({
  key,
  url: `http://media.test/stream/${key}`,
  durationMs: 200_000,
  finished: false,
});

/** A song streamed as `opus-96`. */
const opus = (key: string): EngineSource => ({ ...source(key), webm: true });

const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

const setup = () => {
  const failing = new Set<string>();
  const lengths = new Map<string, number>();
  const elements: Array<StandInAudio> = [];

  const engine = new HtmlAudioEngine(() => {
    const element = new StandInAudio(failing, lengths);

    elements.push(element);

    return element;
  });

  const events: Array<EngineEvent> = [];

  const stop = engine.subscribe((event) => {
    events.push(event);
  });

  const playingElement = (): StandInAudio => {
    const element = elements.find((candidate) => !candidate.paused);

    if (element === undefined) throw new Error("No element is playing");

    return element;
  };

  return { engine, failing, lengths, elements, events, stop, playingElement };
};

describe("HtmlAudioEngine", () => {
  // Node has no media elements; the engine reads only these constants from their classes.
  beforeEach(() => {
    vi.stubGlobal("HTMLMediaElement", { HAVE_METADATA: 1, HAVE_FUTURE_DATA: 3 });
    vi.stubGlobal("MediaError", {
      MEDIA_ERR_ABORTED: 1,
      MEDIA_ERR_NETWORK: 2,
      MEDIA_ERR_DECODE: 3,
      MEDIA_ERR_SRC_NOT_SUPPORTED: 4,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps a speed it was given across loads, and starts the preloaded song at it", async () => {
    const { engine, stop, playingElement } = setup();
    const a = source("a");
    const b = source("b");

    try {
      engine.setPlaybackRate(1.05);
      await engine.load(a, 0, true);

      expect(playingElement().playbackRate).toBe(1.05);

      engine.preload(b);
      await settle();
      playingElement().finish();
      await settle();

      expect(playingElement().src).toBe(b.url);
      expect(playingElement().playbackRate).toBe(1.05);

      engine.setPlaybackRate(1);

      expect(playingElement().playbackRate).toBe(1);
    } finally {
      stop();
      engine.unload();
    }
  });

  it.each([
    ["Infinity", source("a"), Number.POSITIVE_INFINITY],
    ["NaN, as Safari shows for WebM", opus("a"), Number.NaN],
    ["what has arrived, as some Firefox versions show for WebM", opus("a"), 5],
  ])("seeks past what a live stream has when its length is %s", async (_name, a, length) => {
    const { engine, lengths, events, stop, playingElement } = setup();

    try {
      lengths.set(a.url, length);
      lengths.set(`${a.url}?start=90000`, length);
      await engine.load(a, 90_000, true);

      expect(playingElement().src).toBe(`${a.url}?start=90000`);
      expect(engine.samplePlayback()).toStrictEqual({ positionMs: 90_000, playing: true });

      engine.seek(30_000);
      await settle();

      expect(playingElement().src).toBe(`${a.url}?start=30000`);
      playingElement().currentTime = 4;
      expect(engine.samplePlayback().positionMs).toBe(34_000);
      expect(events.some((event) => event.type === "error")).toBe(false);
    } finally {
      stop();
      engine.unload();
    }
  });

  it.each([
    ["a file that is not WebM when its length is unknown", source("a"), Number.NaN],
    ["a finished WebM file", opus("a"), 199.98],
  ])("seeks within %s", async (_name, a, length) => {
    const { engine, lengths, events, stop, playingElement } = setup();

    try {
      lengths.set(a.url, length);
      await engine.load(a, 0, true);
      engine.seek(90_000);
      await settle();

      expect(playingElement().src).toBe(a.url);
      expect(playingElement().currentTime).toBe(90);

      playingElement().currentTime = 199.98;
      playingElement().finish();
      expect(events.at(-1)).toStrictEqual({ type: "ended" });
    } finally {
      stop();
      engine.unload();
    }
  });

  it("goes on with the song when a WebM stream closes early", async () => {
    const { engine, lengths, events, stop, playingElement } = setup();
    const a = opus("a");

    try {
      lengths.set(a.url, 3.6);
      await engine.load(a, 0, true);
      playingElement().currentTime = 3.6;
      playingElement().finish();
      await settle();

      expect(playingElement().src).toBe(`${a.url}?start=3600`);
      expect(events.some((event) => event.type === "ended")).toBe(false);
    } finally {
      stop();
      engine.unload();
    }
  });

  it.each([
    ["closes in its first seconds", 0, 1],
    ["resumes past the little it has so far", 1500, 0.8],
  ])("starts a WebM stream over when it %s", async (_name, startMs, length) => {
    const { engine, lengths, stop, playingElement } = setup();
    const a = opus("a");

    try {
      lengths.set(a.url, length);
      await engine.load(a, startMs, true);

      if (startMs === 0) {
        playingElement().currentTime = length;
        playingElement().finish();
        await settle();
      }

      expect(playingElement().src).toBe(a.url);
      expect(engine.samplePlayback()).toStrictEqual({ positionMs: 0, playing: true });
    } finally {
      stop();
      engine.unload();
    }
  });

  it("goes on with the song when a WebM stream stalls at the length it has so far", async () => {
    vi.useFakeTimers();
    const { engine, lengths, stop, playingElement } = setup();
    const a = opus("a");

    try {
      lengths.set(a.url, 3.6);
      const loaded = engine.load(a, 0, true);

      await vi.advanceTimersByTimeAsync(0);
      await loaded;
      playingElement().currentTime = 2.5;
      await vi.advanceTimersByTimeAsync(4000);

      expect(playingElement().src).toBe(`${a.url}?start=2500`);
    } finally {
      stop();
      engine.unload();
    }
  });

  it.each([
    ["on its own after a few seconds", 4000],
    ["when the listener pauses", 0],
  ])("fails a WebM stream that ends without saying so: %s", async (_name, waitMs) => {
    vi.useFakeTimers();
    const { engine, lengths, elements, events, stop } = setup();
    const a = opus("a");

    vi.stubGlobal("fetch", () => Promise.resolve(new Response("audio")));

    try {
      lengths.set(a.url, 3.6);
      const loaded = engine.load(a, 0, true);

      await vi.advanceTimersByTimeAsync(0);
      await loaded;
      const element = elements.find((candidate) => !candidate.paused);

      if (element === undefined) throw new Error("No element is playing");
      element.currentTime = 3.6;
      element.ended = true;

      if (waitMs === 0) {
        engine.pause();

        expect(events.at(-1)).toStrictEqual({ type: "paused" });
        expect(engine.samplePlayback()).toStrictEqual({ positionMs: 3600, playing: false });
      }

      await vi.advanceTimersByTimeAsync(waitMs);

      expect(events.at(-1)).toMatchObject({ type: "error", reason: "network" });
      expect(element.src).toBe(a.url);
      expect(engine.samplePlayback().playing).toBe(false);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("follows a seek away from a position that fails to open", async () => {
    const { engine, failing, stop, playingElement } = setup();
    const a = opus("a");
    const asked: Array<string> = [];

    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);

      return Promise.resolve(new Response("audio"));
    });

    try {
      failing.add(`${a.url}?start=250000`);
      await engine.load({ ...a, durationMs: 300_000 }, 0, true);
      engine.seek(250_000);
      engine.seek(230_000);
      await settle();

      expect(playingElement().src).toBe(`${a.url}?start=230000`);
      expect(asked).toStrictEqual([]);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("plays where a seek went while the server was asked about a position past the end", async () => {
    const { engine, failing, lengths, stop, playingElement } = setup();
    const a = opus("a");
    const answers: Array<(response: Response) => void> = [];

    vi.stubGlobal(
      "fetch",
      () =>
        new Promise<Response>((resolve) => {
          answers.push(resolve);
        }),
    );

    try {
      lengths.set(a.url, 190);
      failing.add(`${a.url}?start=195000`);
      await engine.load(a, 0, false);
      engine.preload(opus("b"));
      engine.seek(195_000);
      await settle();
      engine.seek(20_000);
      expect(answers).toHaveLength(1);
      answers[0]?.(new Response(""));
      await settle();

      expect(engine.samplePlayback()).toStrictEqual({ positionMs: 20_000, playing: false });

      await engine.play();

      expect(playingElement().src).toBe(`${a.url}?start=20000`);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("gives a seek its own tries while the server is busy", async () => {
    vi.useFakeTimers();
    const { engine, failing, events, stop, playingElement } = setup();
    const a = { ...opus("a"), durationMs: 300_000 };
    const busy = `${a.url}?start=250000`;
    const free = `${a.url}?start=100000`;

    vi.stubGlobal("fetch", (url: string) => {
      if (url === free) failing.delete(free);

      return Promise.resolve(new Response(null, { status: 503, headers: { "retry-after": "1" } }));
    });

    try {
      failing.add(busy);
      failing.add(free);
      const loaded = engine.load(a, 250_000, true);

      // The fourth and last wait for the busy position.
      await vi.advanceTimersByTimeAsync(3500);
      engine.seek(100_000);
      await vi.advanceTimersByTimeAsync(2000);
      await loaded;

      expect(events.some((event) => event.type === "error")).toBe(false);
      expect(playingElement().src).toBe(free);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("ends with a finished WebM file that is shorter than the scan said", async () => {
    const { engine, failing, lengths, events, stop, playingElement } = setup();
    const a = opus("a");

    // The media service has nothing past the file's end.
    vi.stubGlobal("fetch", () => Promise.resolve(new Response("")));

    try {
      lengths.set(a.url, 190);
      failing.add(`${a.url}?start=190000`);
      await engine.load(a, 0, true);
      playingElement().currentTime = 190;
      playingElement().finish();
      await settle();
      await settle();

      expect(events.at(-1)).toStrictEqual({ type: "ended" });
      expect(events.some((event) => event.type === "error")).toBe(false);

      // As the player does at the end of the queue, for the song to play again.
      engine.seek(0);
      await settle();
      await engine.play();

      expect(playingElement().src).toBe(a.url);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("stays paused when sought past the song's end, and moves on when played", async () => {
    const { engine, failing, lengths, elements, events, stop, playingElement } = setup();
    const a = opus("a");
    const b = opus("b");

    vi.stubGlobal("fetch", () => Promise.resolve(new Response("")));

    try {
      lengths.set(a.url, 190);
      failing.add(`${a.url}?start=195000`);
      await engine.load(a, 0, false);
      engine.preload(b);
      engine.seek(195_000);
      await settle();
      await settle();

      expect(engine.samplePlayback()).toStrictEqual({ positionMs: 195_000, playing: false });
      expect(elements.every((element) => element.paused)).toBe(true);

      engine.seek(20_000);
      await settle();
      expect(engine.samplePlayback()).toStrictEqual({ positionMs: 20_000, playing: false });

      engine.seek(195_000);
      await settle();
      await settle();
      await engine.play();

      expect(playingElement().src).toBe(b.url);
      expect(events.filter((event) => event.type === "advanced")).toHaveLength(1);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("reports the next song's failure when its preload had already failed", async () => {
    const { engine, failing, events, stop, playingElement } = setup();
    const a = source("a");
    const b = source("b");

    try {
      await engine.load(a, 0, true);
      failing.add(b.url);
      engine.preload(b);
      await settle();
      playingElement().finish();
      await settle();

      expect(events.filter((event) => event.type === "advanced")).toStrictEqual([
        { type: "advanced", key: "b" },
      ]);
      expect(events.at(-1)).toMatchObject({ type: "error", reason: "unsupported" });
    } finally {
      stop();
      engine.unload();
    }
  });

  it("plays the next song when only its preload failed", async () => {
    const { engine, failing, elements, events, stop, playingElement } = setup();
    const a = source("a");
    const b = source("b");

    try {
      await engine.load(a, 0, true);
      failing.add(b.url);
      engine.preload(b);
      await settle();
      failing.delete(b.url);
      playingElement().finish();
      await settle();

      expect(elements.find((element) => element.src === b.url)?.paused).toBe(false);
      expect(engine.samplePlayback().playing).toBe(true);
      expect(events.some((event) => event.type === "error")).toBe(false);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("plays a song chosen explicitly when only its preload failed", async () => {
    const { engine, failing, elements, events, stop } = setup();
    const a = source("a");
    const b = source("b");

    try {
      await engine.load(a, 0, true);
      failing.add(b.url);
      engine.preload(b);
      await settle();
      failing.delete(b.url);
      // Not awaited: before the fix the load waited forever on the failed element.
      void engine.load(b, 0, true);
      await settle();

      expect(elements.find((element) => element.src === b.url)?.paused).toBe(false);
      expect(engine.samplePlayback().playing).toBe(true);
      expect(events.some((event) => event.type === "error")).toBe(false);
    } finally {
      stop();
      engine.unload();
    }
  });

  it("reports the failure of a song chosen explicitly whose preload had failed", async () => {
    const { engine, failing, events, stop } = setup();
    const a = source("a");
    const b = source("b");

    try {
      await engine.load(a, 0, true);
      failing.add(b.url);
      engine.preload(b);
      await settle();
      // Not awaited: before the fix the load waited forever on the failed element.
      void engine.load(b, 0, true);
      await settle();

      expect(events.filter((event) => event.type === "error")).toMatchObject([
        { type: "error", reason: "unsupported" },
      ]);
    } finally {
      stop();
      engine.unload();
    }
  });
});
