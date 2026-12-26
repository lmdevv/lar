import { delay, MAX_BUSY_RETRIES } from "@lar-media/player/busy-retry";
import type {
  EngineErrorReason,
  EngineName,
  EnginePlayback,
  EngineEvent,
  EngineSource,
  PlayerEngine,
} from "@lar-media/player/engine";
import { endedEarly, OffsetProbe, offsetUrl, probeOffset } from "@lar-media/player/stream-offset";

/** What a native player is doing with its stream. */
export type OutputControl = "playing" | "waiting" | "paused";

/** One status report from a native player. */
export interface OutputStatus {
  /** The stream opened and can play. */
  readonly loaded: boolean;
  /** Playing, waiting for data to play, or paused. */
  readonly control: OutputControl;
  /** Position in the opened stream, in milliseconds. */
  readonly positionMs: number;
  /** The stream's length, or null while unknown: always for a transcode the server still writes. */
  readonly durationMs: number | null;
  /**
   * The stream played to its end. The report can arrive after a seek has moved the player back
   * from there, so `positionMs` is where the player is when it reports.
   */
  readonly finished: boolean;
  /** Why the stream failed, or null. */
  readonly error: string | null;
}

/** What the lock screen and Control Center show for the song that plays. */
export interface LockScreenInfo {
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  /** An absolute URL. */
  readonly artworkUrl: string | null;
}

/** One native player holding one opened stream. */
export interface AudioOutput {
  /**
   * Names this player to the app's `RemoteCommands` module, whose plays and pauses carry the id of
   * the player they acted on.
   */
  readonly id: string;
  /**
   * Reads native output now, independently of a queued status callback. A play asked of the player
   * reads as waiting until the player starts it.
   */
  readonly samplePlayback: () => Pick<OutputStatus, "positionMs" | "control">;
  readonly play: () => void;
  readonly pause: () => void;
  /** Moves to `positionMs` in this stream. */
  readonly seek: (positionMs: number) => Promise<void>;
  readonly setVolume: (volume: number) => void;
  /**
   * Plays at `rate` times normal speed, keeping the pitch; a paused player starts at it when it
   * plays.
   */
  readonly setRate: (rate: number) => void;
  /**
   * Puts this player on the lock screen with `info`, or takes it off with null. `live` hides the
   * scrubber of a stream whose length is unknown.
   */
  readonly showOnLockScreen: (info: LockScreenInfo | null, live: boolean) => void;
  readonly subscribe: (listener: (status: OutputStatus) => void) => () => void;
  /** Stops the stream and frees the player. */
  readonly release: () => void;
}

/** Opens `url` on a new native player, paused. */
export type OpenOutput = (url: string) => AudioOutput;

/**
 * `open`, observing each stream with `request`, which starts observing one URL and returns how to
 * tell its outcome. The native player fetches the stream itself, so its first failure, the current
 * song's or a preloaded one's, is the only word of that request.
 */
export const observedOpen =
  (open: OpenOutput, request: (url: string) => (status: number | null) => void): OpenOutput =>
  (url) => {
    const told = request(url);
    const output = open(url);

    const stop = output.subscribe((status) => {
      if (status.error === null) return;
      stop();
      told(null);
    });

    return output;
  };

/**
 * One moment of a song change, for the gapless timeline: the song before reached its end, the
 * preloaded player was told to play, and its first report of playing. `at` is on a clock that
 * never jumps, in milliseconds.
 */
export type TimelineMark =
  | {
      readonly kind: "ended";
      readonly key: string;
      readonly positionMs: number;
      readonly durationMs: number;
      readonly at: number;
    }
  | { readonly kind: "handoff"; readonly key: string; readonly at: number }
  | {
      readonly kind: "started";
      readonly key: string;
      readonly positionMs: number;
      readonly at: number;
    };

export interface Timeline {
  readonly mark: (mark: TimelineMark) => void;
  readonly now: () => number;
}

const LIVE_RESTART_MS = 2000;

const OPEN_TIMEOUT_MS = 15_000;

const MAX_RECOVERIES = 3;

const RECOVERED_MS = 2000;

// Leave room for rounded durations and final status updates on players that report their end.
const END_OVERRUN_MS = 500;

/** A seek in a stream that can seek, from when it is asked for until the player lands it. */
interface Seeking {
  /** Where the latest seek takes the player. Until it lands, statuses carry an older position. */
  positionMs: number;
  /** The player played to its end before the seek landed. */
  ended: boolean;
}

/** One opened stream on one native player. */
interface Stream {
  readonly output: AudioOutput;
  /** Song position where the stream starts: 0 for the song's own URL, the offset for `&start=`. */
  readonly startMs: number;
  unsubscribe: () => void;
  /** The latest status, or null before the first. */
  status: OutputStatus | null;
  /** The playback state last reported to the engine's listeners for this stream. */
  reported: OutputControl | null;
  /**
   * What the engine last asked of this player. A pause asked before the player's end report
   * arrives holds: the song that follows does not start.
   */
  asked: "play" | "pause";
  /** End inferred from a native clock that keeps running past its duration. */
  inferredEndMs: number | null;
  /** The seek the player has not landed yet, or null. */
  seeking: Seeking | null;
  /** Calls waiting for the stream to open or fail. */
  readonly waiters: Set<(ready: boolean) => void>;
  /** Whether this stream is on the lock screen, and as live or not. */
  shown: { readonly live: boolean } | null;
  /** The song this stream plays was handed over to it without a reload: its start is marked. */
  handedOver: boolean;
}

/**
 * Whether the media service has the finished file for a source: `null` while asking. The file
 * plays and seeks like any other; until it exists the source's URL answers with a live stream.
 */
interface Finished {
  ready: boolean | null;
  readonly abort: AbortController;
  /** Settles once the answer is in. */
  settled: Promise<void>;
}

/** A reopening of the stream at another position, waiting for it to play. */
interface Reopening {
  /** Where playback resumes; later seeks move it. */
  positionMs: number;
  /** Whether playback resumes playing; `play` and `pause` change it meanwhile. */
  play: boolean;
  readonly abort: AbortController;
}

/** The current song or the preloaded next one. */
interface Slot {
  source: EngineSource | null;
  stream: Stream | null;
  finished: Finished | null;
  reopening: Reopening | null;
  /** Recoveries since playback last got going again, and where the last one reopened. */
  recoveries: number;
  recoveredAtMs: number;
  /** Reopenings in a row that met a busy media service or had audio there, each tried again. */
  retries: number;
}

const fetchFinished = async (url: string, signal: AbortSignal): Promise<boolean> => {
  try {
    const response = await fetch(url, { headers: { Range: "bytes=0-0" }, signal });

    void response.body?.cancel().catch(() => undefined);

    return response.ok;
  } catch {
    return false;
  }
};

const isLive = (stream: Stream): boolean =>
  stream.startMs > 0 || (stream.status?.loaded === true && stream.status.durationMs === null);

const streamStartFor = (positionMs: number): number =>
  positionMs < LIVE_RESTART_MS ? 0 : positionMs;

/**
 * A `PlayerEngine` on native audio players. The next song preloads in a second player that starts
 * the moment the current one ends.
 *
 * A song the media service has not transcoded yet arrives as a live stream: it plays at once but
 * AVPlayer cannot seek in it (it ignores the seek). The engine asks the service for the finished
 * file alongside, and a seek opens the song again: from the finished file once it exists, seeking
 * there, else from that position (`&start=`), which the service encodes from there at once; song
 * position is then the offset plus the player's time. The next song preloads from the finished
 * file, so it plays and seeks like any cached one.
 *
 * A live stream that stops before the song does (it ends early or fails) is reopened where it
 * stopped. When that keeps failing the engine asks the service whether any audio is left there:
 * none means the song is over; a busy service (`503`) is asked again after its `Retry-After`.
 *
 * The lock screen, Control Center, headphones, and CarPlay play and pause the native player
 * itself (expo-audio's own remote commands), and iOS pauses it when headphones are unplugged. The
 * engine reports such a change only as the player's state: the app's `RemoteCommands` module tells
 * the controller of the command itself, as a play or a pause it decided, with the player it acted
 * on (`native-host.ts`). An end comes from the player's finish report or a loaded file whose
 * native clock keeps playing past its duration.
 */
export class NativeEngine implements PlayerEngine {
  readonly name: EngineName = "avplayer";
  readonly #open: OpenOutput;
  readonly #timeline: Timeline | null;
  readonly #slots: readonly [Slot, Slot] = [emptySlot(), emptySlot()];
  readonly #listeners = new Set<(event: EngineEvent) => void>();
  #current = 0;
  #volume = 1;
  #rate = 1;
  #lockScreen: LockScreenInfo | null = null;
  #generation = 0;

  constructor(open: OpenOutput, timeline: Timeline | null = null) {
    this.#open = open;
    this.#timeline = timeline;
  }

  /**
   * Whether `playerId` names the current song's native player: the one on the lock screen, which
   * the system's commands act on. False once the engine moved on to another player, the next song's
   * or a reopened stream's.
   */
  isCurrentPlayer(playerId: string | null): boolean {
    const stream = this.#currentSlot().stream;

    return stream !== null && stream.output.id === playerId;
  }

  /**
   * Whether the engine means the current song to play: it asked its player to play, or reopens its
   * stream to play, though the player may have paused itself since.
   */
  meansToPlay(): boolean {
    const slot = this.#currentSlot();

    return slot.reopening?.play ?? slot.stream?.asked === "play";
  }

  /** Samples the current native output, preserving an outstanding seek or reopening target. */
  samplePlayback(): EnginePlayback {
    const slot = this.#currentSlot();

    return {
      positionMs: this.#positionOf(slot),
      playing:
        slot.reopening?.play ??
        (slot.stream !== null && slot.stream.output.samplePlayback().control !== "paused"),
    };
  }

  async load(source: EngineSource, startMs: number, autoplay: boolean): Promise<void> {
    this.#generation += 1;
    const generation = this.#generation;
    const idle = this.#idleSlot();

    if (idle.source?.url === source.url) {
      this.#release(this.#currentSlot());
      this.#current = 1 - this.#current;
    } else {
      const slot = this.#currentSlot();
      this.#release(slot);
      slot.source = source;
      slot.finished = this.#askFinished(source);
    }

    const slot = this.#currentSlot();
    const stream = slot.stream ?? this.#openStream(slot, source.url, 0);
    this.#showLockScreen();

    const early = autoplay && startMs < LIVE_RESTART_MS;

    if (early) this.#play(stream);
    const ready = await this.#whenReady(stream, OPEN_TIMEOUT_MS, null);

    if (generation !== this.#generation || slot.stream !== stream) return;

    if (!ready) {
      if (stream.status?.error == null) this.#onFailure(slot, stream);

      return;
    }

    if (early) return;

    if (isLive(stream) && startMs >= LIVE_RESTART_MS) {
      const reopening = { positionMs: startMs, play: autoplay, abort: new AbortController() };
      slot.reopening = reopening;
      this.#emit({ type: "time", positionMs: startMs });

      if (!autoplay) this.#reportPaused(stream);
      await this.#reopen(slot, reopening);

      return;
    }

    const start = isLive(stream) ? 0 : startMs;

    if (start > 0) await stream.output.seek(start);

    if (generation !== this.#generation || slot.stream !== stream) return;
    this.#emit({ type: "time", positionMs: start });

    if (autoplay) this.#play(stream);
    else this.#reportPaused(stream);
  }

  preload(source: EngineSource | null): void {
    const idle = this.#idleSlot();

    if (source === null) {
      this.#release(idle);

      return;
    }

    if (idle.source?.url === source.url) return;
    this.#release(idle);
    idle.source = source;
    const finished = this.#askFinished(source);
    idle.finished = finished;

    const openWhenFinished = async (): Promise<void> => {
      await finished.settled;

      if (idle.finished === finished && idle.stream === null && !this.#isCurrent(idle)) {
        this.#openStream(idle, source.url, 0);
      }
    };

    void openWhenFinished();
  }

  async play(): Promise<void> {
    const slot = this.#currentSlot();
    const reopening = slot.reopening;

    if (reopening !== null) {
      if (reopening.play) return;
      reopening.play = true;
      this.#emit({ type: "waiting" });

      return;
    }

    if (slot.stream !== null) this.#play(slot.stream);
  }

  pause(): void {
    const slot = this.#currentSlot();
    const reopening = slot.reopening;

    if (reopening !== null) {
      if (!reopening.play) return;
      reopening.play = false;
      this.#emit({ type: "time", positionMs: reopening.positionMs });
      this.#emit({ type: "paused" });

      return;
    }

    const stream = slot.stream;

    if (stream === null) return;
    stream.asked = "pause";
    stream.output.pause();
    this.#emit({ type: "time", positionMs: this.#positionOf(slot) });
    this.#reportPaused(stream);
  }

  seek(positionMs: number): void {
    const slot = this.#currentSlot();
    const stream = slot.stream;

    if (slot.source === null) return;

    if (slot.reopening !== null) slot.reopening.positionMs = positionMs;
    else if (stream !== null && isLive(stream)) {
      const play = stream.reported !== "paused";

      void this.#reopen(slot, { positionMs, play, abort: new AbortController() });
    } else if (stream !== null) void this.#seekStream(slot, stream, positionMs);

    this.#emit({ type: "time", positionMs });
  }

  setVolume(volume: number): void {
    this.#volume = Math.min(1, Math.max(0, volume));

    for (const slot of this.#slots) slot.stream?.output.setVolume(this.#volume);
  }
  /** Plays every stream, the preloaded one included, at `rate` times normal speed from now on. */
  setPlaybackRate(rate: number): void {
    this.#rate = rate;

    for (const slot of this.#slots) slot.stream?.output.setRate(rate);
  }

  unload(): void {
    this.#generation += 1;

    for (const slot of this.#slots) this.#release(slot);
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Shows `info` on the lock screen while a song plays here, or takes the player off it. */
  setLockScreen(info: LockScreenInfo | null): void {
    this.#lockScreen = info;
    const stream = this.#currentSlot().stream;

    if (stream !== null) stream.shown = null;
    this.#showLockScreen();
  }

  #currentSlot(): Slot {
    return this.#current === 0 ? this.#slots[0] : this.#slots[1];
  }

  #idleSlot(): Slot {
    return this.#current === 0 ? this.#slots[1] : this.#slots[0];
  }

  #isCurrent(slot: Slot): boolean {
    return this.#currentSlot() === slot;
  }

  #mark(mark: TimelineMark): void {
    this.#timeline?.mark(mark);
  }

  #now(): number {
    return this.#timeline?.now() ?? 0;
  }

  #emit(event: EngineEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #askFinished(source: EngineSource): Finished {
    const abort = new AbortController();

    if (source.finished) return { ready: true, abort, settled: Promise.resolve() };

    const finished: Finished = { ready: null, abort, settled: Promise.resolve() };

    const ask = async (): Promise<void> => {
      finished.ready = await fetchFinished(source.url, abort.signal);
    };

    finished.settled = ask();

    return finished;
  }

  #openStream(slot: Slot, url: string, startMs: number): Stream {
    this.#releaseStream(slot);
    const output = this.#open(url);
    output.setVolume(this.#volume);
    output.setRate(this.#rate);

    const stream: Stream = {
      output,
      startMs,
      unsubscribe: () => {},
      status: null,
      reported: null,
      asked: "pause",
      inferredEndMs: null,
      seeking: null,
      waiters: new Set(),
      shown: null,
      handedOver: false,
    };

    stream.unsubscribe = output.subscribe((status) => {
      this.#onStatus(slot, stream, status);
    });

    slot.stream = stream;

    return stream;
  }

  #releaseStream(slot: Slot): void {
    const stream = slot.stream;

    if (stream === null) return;
    slot.stream = null;
    stream.unsubscribe();
    stream.output.release();

    for (const settle of stream.waiters) settle(false);
  }

  #release(slot: Slot): void {
    slot.reopening?.abort.abort();
    slot.reopening = null;
    slot.finished?.abort.abort();
    slot.finished = null;
    this.#releaseStream(slot);
    slot.source = null;
    slot.recoveries = 0;
    slot.recoveredAtMs = 0;
    slot.retries = 0;
  }

  #whenReady(stream: Stream, ms: number, signal: AbortSignal | null): Promise<boolean> {
    if (stream.status?.loaded === true) return Promise.resolve(true);

    if (stream.status?.error != null) return Promise.resolve(false);

    return new Promise((resolve) => {
      const settle = (ready: boolean): void => {
        stream.waiters.delete(settle);
        signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        resolve(ready);
      };

      const abort = (): void => {
        settle(false);
      };

      const timer = setTimeout(abort, ms);

      stream.waiters.add(settle);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  async #seekStream(slot: Slot, stream: Stream, positionMs: number): Promise<void> {
    stream.inferredEndMs = null;

    if (stream.seeking !== null) {
      stream.seeking.positionMs = positionMs;

      return;
    }

    const seeking: Seeking = { positionMs, ended: false };
    stream.seeking = seeking;

    try {
      await this.#land(slot, stream, seeking);
    } finally {
      stream.seeking = null;
    }

    if (seeking.ended && slot.stream === stream) this.#onFinished(slot, stream, seeking.positionMs);
  }

  async #land(slot: Slot, stream: Stream, seeking: Seeking): Promise<void> {
    const target = seeking.positionMs;

    try {
      await stream.output.seek(target);
    } catch (error) {
      if (slot.stream !== stream || seeking.positionMs === target) throw error;
    }

    if (slot.stream === stream && seeking.positionMs !== target) {
      await this.#land(slot, stream, seeking);
    }
  }

  #positionOf(slot: Slot): number {
    if (slot.reopening !== null) return slot.reopening.positionMs;
    const stream = slot.stream;

    if (stream === null) return 0;

    if (stream.inferredEndMs !== null) return stream.inferredEndMs;

    if (stream.seeking !== null) return stream.seeking.positionMs;
    const measured = stream.output.samplePlayback().positionMs;

    const positionMs =
      stream.status?.finished === true && isLive(stream)
        ? Math.max(measured, stream.status.positionMs)
        : measured;

    return stream.startMs + Math.round(positionMs);
  }

  #reportPaused(stream: Stream): void {
    if (stream.reported === "paused") return;
    stream.reported = "paused";
    this.#emit({ type: "paused" });
  }

  /** Means `stream` to play, and starts its player unless it plays, or waits to, already. */
  #play(stream: Stream): void {
    stream.asked = "play";

    if (stream.output.samplePlayback().control === "paused") stream.output.play();
  }

  #onStatus(slot: Slot, stream: Stream, reported: OutputStatus): void {
    if (slot.stream !== stream || stream.inferredEndMs !== null) return;
    const measured = stream.output.samplePlayback();

    const status: OutputStatus = {
      ...reported,
      positionMs: measured.positionMs,
      control: measured.control,
    };

    const previous = stream.status;
    const wasLoaded = previous?.loaded === true;

    stream.status =
      status.finished && previous !== null && isLive(stream)
        ? { ...status, positionMs: Math.max(status.positionMs, previous.positionMs) }
        : status;

    if (status.loaded || status.error !== null) {
      for (const settle of stream.waiters) settle(status.loaded);
    }

    if (!this.#isCurrent(slot) && status.error !== null) {
      // A player reports its failure once and never plays again: the song opens anew at its turn.
      this.#releaseStream(slot);

      return;
    }

    if (!this.#isCurrent(slot) || slot.source === null || slot.reopening !== null) return;

    if (status.loaded && !wasLoaded) this.#showLockScreen();

    if (status.error !== null) {
      this.#onFailure(slot, stream);

      return;
    }

    const seeking = stream.seeking;

    if (seeking !== null && (status.finished || seeking.ended)) {
      seeking.ended = true;

      return;
    }

    if (status.finished) {
      this.#onFinished(slot, stream, this.#positionOf(slot));

      return;
    }

    if (
      seeking === null &&
      stream.asked === "play" &&
      status.control === "playing" &&
      !isLive(stream) &&
      status.durationMs !== null &&
      status.positionMs > status.durationMs + END_OVERRUN_MS
    ) {
      stream.inferredEndMs = status.durationMs;
      stream.output.pause();
      this.#onFinished(slot, stream, status.durationMs);

      return;
    }

    const positionMs = this.#positionOf(slot);

    if (status.control !== stream.reported) {
      if (status.control === "paused") {
        if (stream.reported === null) return;
        this.#emit({ type: "time", positionMs });
        this.#reportPaused(stream);

        return;
      }

      stream.reported = status.control;

      if (status.control === "playing" && stream.handedOver) {
        stream.handedOver = false;
        this.#mark({ kind: "started", key: slot.source.key, positionMs, at: this.#now() });
      }

      this.#emit({ type: status.control });
    }

    if (status.control !== "playing" || stream.seeking !== null) return;

    if (positionMs > slot.recoveredAtMs + RECOVERED_MS) slot.recoveries = 0;
    this.#emit({ type: "time", positionMs });
  }

  #onFailure(slot: Slot, stream: Stream): void {
    if (isLive(stream)) {
      void this.#recover(slot, stream.reported !== "paused");

      return;
    }

    this.#fail("unsupported", stream.status?.error ?? "The stream did not start");
  }

  #onFinished(slot: Slot, stream: Stream, positionMs: number): void {
    if (!isLive(stream) && endedEarly(positionMs, stream.status?.durationMs ?? 0)) {
      if (stream.reported !== "paused") this.#play(stream);

      return;
    }

    const playing = stream.asked === "play";

    stream.reported = "paused";
    stream.asked = "pause";

    if (isLive(stream) && endedEarly(positionMs, slot.source?.durationMs ?? 0)) {
      void this.#recover(slot, playing);

      return;
    }

    this.#advance(slot, playing);
  }

  #fail(reason: EngineErrorReason, message: string): void {
    this.#emit({ type: "error", reason, message });
  }

  /**
   * Moves on from the song in `finished`, which played to its end: the preloaded song starts at
   * once. With nothing preloaded, or with the song paused as it ended (`playing` false), the engine
   * reports the end and the controller picks what follows.
   */
  #advance(finished: Slot, playing: boolean): void {
    const next = this.#idleSlot();
    const source = next.source;

    if (source === null || !playing) {
      this.#emit({ type: "time", positionMs: this.#positionOf(finished) });
      this.#emit({ type: "ended" });

      return;
    }

    const ended = finished.source;

    if (ended !== null) {
      this.#mark({
        kind: "ended",
        key: ended.key,
        positionMs: this.#positionOf(finished),
        durationMs: ended.durationMs,
        at: this.#now(),
      });
    }

    const stream = next.stream ?? this.#openStream(next, source.url, 0);

    stream.handedOver = true;
    this.#mark({ kind: "handoff", key: source.key, at: this.#now() });
    this.#play(stream);
    this.#current = 1 - this.#current;
    this.#showLockScreen();
    this.#emit({ type: "advanced", key: source.key });
    this.#emit({ type: "time", positionMs: 0 });
    this.#release(finished);
  }

  async #recover(slot: Slot, play: boolean): Promise<void> {
    if (slot.reopening !== null || slot.source === null) return;
    const positionMs = this.#positionOf(slot);
    const reopening = { positionMs, play, abort: new AbortController() };

    if (slot.recoveries >= MAX_RECOVERIES) {
      await this.#settleFailure(slot, reopening, false);

      return;
    }

    slot.recoveries += 1;
    slot.recoveredAtMs = positionMs;
    await this.#reopen(slot, reopening);
  }

  async #settleFailure(slot: Slot, reopening: Reopening, retryAudio: boolean): Promise<void> {
    const source = slot.source;

    if (source === null) return;
    slot.reopening = reopening;

    const probe = await probeOffset(
      offsetUrl(source.url, reopening.positionMs),
      reopening.abort.signal,
    );

    if (slot.reopening !== reopening) return;

    const busy = OffsetProbe.$is("Busy")(probe);

    const again =
      slot.retries < MAX_BUSY_RETRIES &&
      (busy || (retryAudio && OffsetProbe.$is("Audio")(probe) && slot.retries === 0));

    if (again) {
      slot.retries += 1;

      if (busy) {
        await delay(probe.retryAfterMs, reopening.abort.signal);

        if (slot.reopening !== reopening) return;
      }

      await this.#reopen(slot, reopening);

      return;
    }

    slot.reopening = null;

    if (!this.#isCurrent(slot)) return;

    OffsetProbe.$match(probe, {
      Empty: () => {
        this.#advance(slot, reopening.play);
      },
      Expired: () => {
        this.#fail("expired", "The media server refused the stream’s ticket");
      },
      Audio: () => {
        this.#fail("decode", "The stream has audio there that could not be played");
      },
      Busy: () => {
        this.#fail("network", "The media server stayed busy");
      },
      Failed: () => {
        this.#fail("network", "The audio stopped and could not be loaded again");
      },
    });
  }

  async #reopen(slot: Slot, reopening: Reopening): Promise<void> {
    const source = slot.source;

    if (source === null) return;
    slot.reopening = reopening;

    if (reopening.play) this.#emit({ type: "waiting" });
    const target = reopening.positionMs;
    const whole = slot.finished?.ready === true || streamStartFor(target) === 0;

    const stream = whole
      ? this.#openStream(slot, source.url, 0)
      : this.#openStream(slot, offsetUrl(source.url, target), target);

    stream.reported = reopening.play ? "waiting" : "paused";
    const ready = await this.#whenReady(stream, OPEN_TIMEOUT_MS, reopening.abort.signal);

    if (slot.reopening !== reopening) return;

    if (!ready) {
      this.#releaseStream(slot);
      await this.#settleFailure(slot, reopening, true);

      return;
    }

    const wanted = streamStartFor(reopening.positionMs);

    if (isLive(stream) && wanted !== stream.startMs) {
      if (slot.finished !== null) slot.finished.ready = false;
      await this.#reopen(slot, reopening);

      return;
    }

    if (!isLive(stream) && reopening.positionMs > 0) {
      await this.#seekReopened(slot, stream, reopening);

      if (slot.reopening !== reopening) return;
    }

    slot.reopening = null;
    slot.retries = 0;
    this.#showLockScreen();

    if (reopening.play) this.#play(stream);
    else {
      // A pause can come after the stream opened to play, and the next seek reads this.
      stream.reported = "paused";
      this.#emit({ type: "time", positionMs: this.#positionOf(slot) });
    }
  }

  /** Seeks to where `reopening` stands, and again when a newer seek moved it meanwhile. */
  async #seekReopened(slot: Slot, stream: Stream, reopening: Reopening): Promise<void> {
    const target = reopening.positionMs;

    await stream.output.seek(target);

    if (slot.reopening === reopening && reopening.positionMs !== target) {
      await this.#seekReopened(slot, stream, reopening);
    }
  }

  #showLockScreen(): void {
    const stream = this.#currentSlot().stream;

    if (stream === null) return;
    const live = isLive(stream);

    if (stream.shown?.live === live) return;
    stream.shown = { live };
    stream.output.showOnLockScreen(this.#lockScreen, live);
  }
}

function emptySlot(): Slot {
  return {
    source: null,
    stream: null,
    finished: null,
    reopening: null,
    recoveries: 0,
    recoveredAtMs: 0,
    retries: 0,
  };
}
