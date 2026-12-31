import { delay, MAX_BUSY_RETRIES } from "./busy-retry";
import type {
  EngineName,
  EnginePlayback,
  EngineErrorReason,
  EngineEvent,
  EngineSource,
  PlayerEngine,
} from "./engine";
import { primeInGesture } from "./prime-audio";
import { endedEarly, OffsetProbe, offsetUrl, probeOffset } from "./stream-offset";

const TIME_INTERVAL_MS = 200;

const LIVE_RESTART_MS = 2000;

const STALL_MS = 3000;

const WAITING_STALL_MS = 8000;

const REOPEN_TIMEOUT_MS = 15_000;

const MAX_RECOVERIES = 3;

const RECOVERED_MS = 2000;

/**
 * The parts of an `HTMLAudioElement` the engine uses. A browser's element is one; a test drives
 * the engine with a stand-in.
 */
export interface AudioElement extends Pick<
  HTMLAudioElement,
  | "readyState"
  | "duration"
  | "buffered"
  | "paused"
  | "seeking"
  | "ended"
  | "error"
  | "currentTime"
  | "preload"
  | "src"
  | "volume"
  | "playbackRate"
  | "defaultPlaybackRate"
  | "play"
  | "pause"
  | "load"
  | "removeAttribute"
> {
  addEventListener(type: string, listener: () => void, options?: AddEventListenerOptions): void;
  removeEventListener(type: string, listener: () => void): void;
}

/** A reopening of the stream at another position, waiting for it to play. */
interface Reopening {
  /** Where playback resumes; later seeks move it. */
  positionMs: number;
  /** Whether playback resumes playing; `play` and `pause` change it meanwhile. */
  play: boolean;
  /** Cancels what the reopening waits for. */
  readonly abort: AbortController;
}

/**
 * How waiting for an element to play ended: it can play; an `error` event, a timeout, or a cancel
 * ended the wait; or it already held an error when the wait began.
 */
type Readiness = "ready" | "failed" | "held-error";

/** When the current stream last showed progress, for spotting one that stopped. */
interface Watch {
  readonly currentTime: number;
  readonly at: number;
}

/** One of the two audio elements and the source it holds. */
interface Slot {
  readonly element: AudioElement;
  source: EngineSource | null;
  reopening: Reopening | null;
  /**
   * Where in the song the element's stream starts, in milliseconds: 0 for the song's own URL,
   * the offset for a stream opened part-way (`&start=`). Song position is this plus the
   * element's `currentTime`.
   */
  startMs: number;
  /** The element plays a stream of unknown length (see `isLive`); known from its metadata. */
  live: boolean;
  /** The song has nothing left where it stands, and the element is empty: playing moves on. */
  over: boolean;
  watch: Watch | null;
  /** Recoveries since playback last got going again, and where the last one reopened. */
  recoveries: number;
  recoveredAtMs: number;
  /**
   * Reopenings in a row that failed while the media service was busy or had audio there, each
   * opened again (see `#settleFailure`).
   */
  retries: number;
}

/** True when an element found a stream without a length: `Infinity`, or `NaN` for WebM in Safari. */
const isLive = ({ readyState, duration }: AudioElement, source: EngineSource | null): boolean =>
  readyState >= HTMLMediaElement.HAVE_METADATA &&
  (duration === Number.POSITIVE_INFINITY || (source?.webm === true && Number.isNaN(duration)));

/**
 * True when the element's length is short of the song. Some Firefox versions give WebM that is still
 * being written the length that has arrived, so the media service can have more.
 */
const fallsShort = ({ element, source }: Slot): boolean =>
  source?.webm === true &&
  (source.durationMs === 0 || endedEarly(element.duration * 1000, source.durationMs));

const errorReason = (error: MediaError | null): EngineErrorReason => {
  if (error?.code === MediaError.MEDIA_ERR_NETWORK) return "network";

  if (error?.code === MediaError.MEDIA_ERR_DECODE) return "decode";

  return "unsupported";
};

/**
 * A `PlayerEngine` on two `HTMLAudioElement`s. The idle element preloads the next source; when
 * the current one ends, the engine starts the idle one from the `ended` handler and swaps roles.
 * The gap is whatever the browser needs to start a primed element (tens of milliseconds), so this
 * is "nearly gapless", not sample-accurate.
 *
 * A song the media service is still transcoding arrives as a live stream that plays at once but
 * cannot be sought in. A seek in one (or a load that starts past `LIVE_RESTART_MS`) opens the
 * song again from that position (`&start=`), which the service encodes from there at once; song
 * position is then the offset plus the element's time.
 *
 * A live stream can also stop before the song does: a proxy closes a connection the browser has
 * not read from in a while, or ffmpeg dies. The engine notices (an `ended` short of the song's
 * length, an `error`, or time that stops moving while playing, which is all Safari shows) and
 * reopens the song where it stopped. When that keeps failing it asks the service whether any
 * audio is left there: none means the song is over. A service busy with other seeks (`503`) is
 * asked again after its `Retry-After`, a few times; anything else is reported as an error.
 */
export class HtmlAudioEngine implements PlayerEngine {
  readonly name: EngineName = "html-audio";
  readonly #slots: readonly [Slot, Slot];
  readonly #listeners = new Set<(event: EngineEvent) => void>();
  #current = 0;
  #volume = 1;
  #generation = 0;
  #ticker: ReturnType<typeof setInterval> | null = null;
  #cancelLoad: (() => void) | null = null;

  /**
   * @param createElement - Makes each audio element. Pass a factory to route output through Web
   *   Audio (a visualizer, an equalizer, or a capture-based gap measurement).
   */
  constructor(createElement: () => AudioElement = () => new Audio()) {
    this.#slots = [this.#emptySlot(createElement()), this.#emptySlot(createElement())];

    for (const slot of this.#slots) this.#attach(slot);
  }

  /** Reads the current element, or the target of a stream being reopened. */
  samplePlayback(): EnginePlayback {
    const slot = this.#currentSlot();

    return {
      positionMs: this.#positionOf(slot),
      playing: slot.reopening?.play ?? (slot.source !== null && !slot.element.paused),
    };
  }

  /** Loads `source` into the current element, seeks to `startMs`, and plays when `autoplay`. */
  async load(source: EngineSource, startMs: number, autoplay: boolean): Promise<void> {
    this.#generation += 1;
    this.#cancelLoad?.();
    const generation = this.#generation;
    const idle = this.#idleSlot();

    if (idle.source?.url === source.url) {
      this.#release(this.#currentSlot());
      this.#promote();
    } else {
      const slot = this.#currentSlot();
      this.#release(slot);
      slot.element.preload = "auto";
      slot.element.src = source.url;
      slot.element.load();
    }

    const slot = this.#currentSlot();
    slot.source = source;
    const readiness = await this.#whenReady(slot.element);

    if (generation !== this.#generation) return;

    // The `error` listener reports an `error` event; a held error's event has passed.
    if (readiness === "held-error") this.#fail(slot.element.error);

    if (readiness !== "ready") return;

    if (startMs >= LIVE_RESTART_MS && !this.#reaches(slot, startMs)) {
      const reopening = { positionMs: startMs, play: autoplay, abort: new AbortController() };
      slot.reopening = reopening;
      this.#emit({ type: "time", positionMs: startMs });

      if (!autoplay) this.#emit({ type: "paused" });
      await this.#reopen(slot, reopening);

      return;
    }

    const start = this.#startIn(slot, startMs);

    if (start > 0) slot.element.currentTime = start / 1000;
    this.#emit({ type: "time", positionMs: start });

    if (autoplay) await this.play();
    else this.#emit({ type: "paused" });
  }

  /** Buffers `source` in the idle element so it can start the moment the current one ends. */
  preload(source: EngineSource | null): void {
    const idle = this.#idleSlot();

    if (source === null) {
      this.#release(idle);

      return;
    }

    if (idle.source?.url === source.url) return;
    this.#release(idle);
    idle.source = source;
    idle.element.preload = "auto";
    idle.element.src = source.url;
    idle.element.load();
  }

  /** Starts output. Emits `autoplay-blocked` when the browser wants a user gesture first. */
  async play(): Promise<void> {
    const slot = this.#currentSlot();
    const reopening = slot.reopening;

    if (reopening !== null) {
      if (reopening.play) return;
      reopening.play = true;
      this.#emit({ type: "waiting" });

      return;
    }

    if (slot.over) this.#advance(slot);
    else if (slot.source !== null) await this.#start(slot);
  }

  pause(): void {
    const slot = this.#currentSlot();

    if (this.#endedUnsaid(slot)) this.#failStream(slot);
    const reopening = slot.reopening;

    if (reopening === null) {
      slot.element.pause();

      return;
    }

    if (!reopening.play) return;
    reopening.play = false;
    this.#emit({ type: "time", positionMs: reopening.positionMs });
    this.#emit({ type: "paused" });
  }

  seek(positionMs: number): void {
    const slot = this.#currentSlot();

    if (slot.source === null) return;
    slot.retries = 0;

    if (slot.reopening !== null) slot.reopening.positionMs = positionMs;
    else if (!this.#reaches(slot, positionMs)) {
      const play = !slot.element.paused;

      void this.#reopen(slot, { positionMs, play, abort: new AbortController() });
    } else slot.element.currentTime = positionMs / 1000;

    this.#emit({ type: "time", positionMs });
  }

  setVolume(volume: number): void {
    this.#volume = Math.min(1, Math.max(0, volume));

    for (const slot of this.#slots) slot.element.volume = this.#volume;
  }

  /**
   * Sets both elements' speed and its default, which loading a source resets the speed to, so the
   * preloaded song starts at it too; the browser keeps the pitch.
   */
  setPlaybackRate(rate: number): void {
    for (const slot of this.#slots) {
      slot.element.defaultPlaybackRate = rate;
      slot.element.playbackRate = rate;
    }
  }

  unlock(): void {
    for (const slot of this.#slots) {
      if (slot.source === null && slot.element.paused) primeInGesture(slot.element);
    }
  }

  unload(): void {
    this.#generation += 1;
    this.#cancelLoad?.();
    this.#stopTicker();

    for (const slot of this.#slots) this.#release(slot);
  }

  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emptySlot(element: AudioElement): Slot {
    return {
      element,
      source: null,
      reopening: null,
      startMs: 0,
      live: false,
      over: false,
      watch: null,
      recoveries: 0,
      recoveredAtMs: 0,
      retries: 0,
    };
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

  #emit(event: EngineEvent): void {
    for (const listener of this.#listeners) listener(event);
  }

  #release(slot: Slot): void {
    slot.reopening?.abort.abort();
    slot.reopening = null;
    slot.source = null;
    slot.startMs = 0;
    slot.live = false;
    slot.over = false;
    slot.watch = null;
    slot.recoveries = 0;
    slot.recoveredAtMs = 0;
    slot.retries = 0;
    slot.element.pause();
    slot.element.removeAttribute("src");
    slot.element.load();
  }

  /** True when a seek within the element gets to `positionMs`. */
  #reaches(slot: Slot, positionMs: number): boolean {
    if (slot.live || slot.over) return false;

    return !fallsShort(slot) || positionMs <= slot.element.duration * 1000;
  }

  /**
   * Where a freshly opened element starts for `positionMs`. A stream still arriving starts at its
   * beginning: under `LIVE_RESTART_MS`, the position may be past what it has so far.
   */
  #startIn(slot: Slot, positionMs: number): number {
    if (slot.live) return 0;

    return positionMs < LIVE_RESTART_MS && fallsShort(slot) ? 0 : positionMs;
  }

  /** True when a stop can be the stream's rather than the song's (see `fallsShort`). */
  #mayBeCut(slot: Slot): boolean {
    const { duration, buffered } = slot.element;

    return (
      slot.live ||
      (fallsShort(slot) && buffered.length > 0 && buffered.end(buffered.length - 1) >= duration)
    );
  }

  /**
   * True when a live WebM ended without a pause or an `ended` event, as WebKitGTK ends one where it
   * was when the last byte arrived. Another start would end the same way.
   */
  #endedUnsaid(slot: Slot): boolean {
    const { ended, paused } = slot.element;

    return ended && !paused && slot.reopening === null && this.#mayBeCut(slot);
  }

  /**
   * Makes the idle slot current. Every promotion goes through here: a preload that failed while
   * idle reported nothing and its `error` event has passed, so starting or waiting on it as it is
   * would stall without a word. It opens again, so it plays or its failure reaches the controller
   * as the current song's.
   */
  #promote(): Slot {
    const next = this.#idleSlot();

    if (next.element.error !== null && next.source !== null) this.#openAt(next, next.source.url, 0);
    this.#current = 1 - this.#current;

    return next;
  }

  /**
   * Waits until `element` can play. `held-error` means it already held an error, whose `error`
   * event has passed, so nothing else will settle or report it.
   */
  #whenReady(
    element: AudioElement,
    limit?: { readonly ms: number; readonly signal: AbortSignal },
  ): Promise<Readiness> {
    if (element.error !== null) return Promise.resolve("held-error");

    if (element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) return Promise.resolve("ready");

    return new Promise((resolve) => {
      const settle = (readiness: Readiness): void => {
        element.removeEventListener("canplay", onReady);
        element.removeEventListener("error", onFail);
        limit?.signal.removeEventListener("abort", onFail);
        clearTimeout(timer);

        if (this.#cancelLoad === onFail) this.#cancelLoad = null;
        resolve(readiness);
      };

      const onReady = (): void => {
        settle("ready");
      };

      const onFail = (): void => {
        settle("failed");
      };

      const timer = limit === undefined ? undefined : setTimeout(onFail, limit.ms);

      element.addEventListener("canplay", onReady);
      element.addEventListener("error", onFail);
      limit?.signal.addEventListener("abort", onFail, { once: true });
      this.#cancelLoad = onFail;
    });
  }

  #positionOf(slot: Slot): number {
    return slot.reopening?.positionMs ?? slot.startMs + Math.round(slot.element.currentTime * 1000);
  }

  #positionMs(): number {
    return this.#positionOf(this.#currentSlot());
  }

  #startTicker(): void {
    if (this.#ticker !== null) return;

    this.#ticker = setInterval(() => {
      this.#watch(this.#currentSlot());
      this.#emit({ type: "time", positionMs: this.#positionMs() });
    }, TIME_INTERVAL_MS);
  }

  #stopTicker(): void {
    if (this.#ticker === null) return;
    clearInterval(this.#ticker);
    this.#ticker = null;
  }

  #watch(slot: Slot): void {
    const { element } = slot;

    if (slot.source === null || slot.reopening !== null || !this.#mayBeCut(slot)) return;

    if (element.paused || element.seeking) {
      slot.watch = null;

      return;
    }

    const now = performance.now();

    if (slot.watch === null || slot.watch.currentTime !== element.currentTime) {
      slot.watch = { currentTime: element.currentTime, at: now };

      if (this.#positionOf(slot) > slot.recoveredAtMs + RECOVERED_MS) slot.recoveries = 0;

      return;
    }

    const limit =
      element.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA ? STALL_MS : WAITING_STALL_MS;

    if (now - slot.watch.at < limit) return;

    if (this.#endedUnsaid(slot)) this.#failStream(slot);
    else void this.#recover(slot, true);
  }

  #attach(slot: Slot): void {
    const { element } = slot;

    element.addEventListener("loadedmetadata", () => {
      slot.live = slot.startMs > 0 || isLive(element, slot.source);
    });

    element.addEventListener("playing", () => {
      if (!this.#isCurrent(slot)) return;
      this.#startTicker();
      this.#emit({ type: "playing" });
    });

    element.addEventListener("waiting", () => {
      if (this.#isCurrent(slot) && slot.source !== null && slot.reopening === null) {
        this.#emit({ type: "waiting" });
      }
    });

    element.addEventListener("pause", () => {
      if (!this.#isCurrent(slot) || slot.source === null || slot.reopening !== null) return;

      if (element.ended) return;
      this.#stopTicker();
      this.#emit({ type: "time", positionMs: this.#positionMs() });
      this.#emit({ type: "paused" });
    });

    element.addEventListener("ended", () => {
      if (!this.#isCurrent(slot) || slot.source === null || slot.reopening !== null) return;

      if (this.#mayBeCut(slot) && endedEarly(this.#positionOf(slot), slot.source.durationMs)) {
        void this.#recover(slot, true);

        return;
      }

      this.#advance(slot);
    });

    element.addEventListener("error", () => {
      if (!this.#isCurrent(slot) || slot.source === null || slot.reopening !== null) return;

      if (this.#mayBeCut(slot)) {
        void this.#recover(slot, !element.paused);

        return;
      }

      this.#stopTicker();
      this.#fail(element.error);
    });
  }

  #fail(error: MediaError | null): void {
    this.#emit({
      type: "error",
      reason: error === null ? "network" : errorReason(error),
      message: error?.message ?? "The audio stopped and could not be loaded again",
    });
  }

  #advance(finished: Slot): void {
    const next = this.#idleSlot();
    const source = next.source;

    if (source === null) {
      this.#stopTicker();
      this.#emit({ type: "time", positionMs: this.#positionMs() });
      this.#emit({ type: "ended" });

      return;
    }

    void this.#start(this.#promote());
    this.#emit({ type: "advanced", key: source.key });
    this.#emit({ type: "time", positionMs: 0 });
    this.#release(finished);
  }

  /** Gives up on the slot's stream: the song moves on when it has no more, and fails otherwise. */
  #failStream(slot: Slot): void {
    slot.recoveries = MAX_RECOVERIES;
    void this.#recover(slot, true);
    slot.element.pause();
  }

  async #recover(slot: Slot, play: boolean): Promise<void> {
    if (slot.reopening !== null || slot.source === null) return;
    const positionMs = this.#positionOf(slot);

    if (slot.recoveries >= MAX_RECOVERIES) {
      this.#stopTicker();
      await this.#settleFailure(
        slot,
        { positionMs, play, abort: new AbortController() },
        slot.element.error,
        false,
      );

      return;
    }

    slot.recoveries += 1;
    slot.recoveredAtMs = positionMs;
    await this.#reopen(slot, { positionMs, play, abort: new AbortController() });
  }

  async #settleFailure(
    slot: Slot,
    reopening: Reopening,
    error: MediaError | null,
    retryAudio: boolean,
  ): Promise<void> {
    const source = slot.source;

    if (source === null) return;
    slot.reopening = reopening;
    const { positionMs } = reopening;
    const probe = await probeOffset(offsetUrl(source.url, positionMs), reopening.abort.signal);

    if (slot.reopening !== reopening) return;

    // A seek meanwhile: the answer is about a position the listener has left.
    if (reopening.positionMs !== positionMs) {
      await this.#reopen(slot, reopening);

      return;
    }

    const again =
      slot.retries < MAX_BUSY_RETRIES &&
      (OffsetProbe.$is("Busy")(probe) ||
        (retryAudio && OffsetProbe.$is("Audio")(probe) && slot.retries === 0));

    if (again) {
      slot.retries += 1;

      if (OffsetProbe.$is("Busy")(probe)) {
        await delay(probe.retryAfterMs, reopening.abort.signal);

        if (slot.reopening !== reopening) return;
      }

      await this.#reopen(slot, reopening);

      return;
    }

    slot.reopening = null;

    if (!this.#isCurrent(slot)) return;

    if (OffsetProbe.$is("Empty")(probe)) {
      slot.over = true;

      if (reopening.play) this.#advance(slot);
    } else if (OffsetProbe.$is("Expired")(probe)) {
      this.#emit({
        type: "error",
        reason: "expired",
        message: "The stream's ticket has expired",
      });
    } else this.#fail(error);
  }

  async #reopen(slot: Slot, reopening: Reopening): Promise<void> {
    const source = slot.source;

    if (source === null) return;
    slot.reopening = reopening;
    this.#stopTicker();
    slot.element.pause();

    if (reopening.play) this.#emit({ type: "waiting" });
    const target = reopening.positionMs;
    const fromStart = target < LIVE_RESTART_MS;

    this.#openAt(
      slot,
      fromStart ? source.url : offsetUrl(source.url, target),
      fromStart ? 0 : target,
    );

    const ready =
      (await this.#whenReady(slot.element, {
        ms: REOPEN_TIMEOUT_MS,
        signal: reopening.abort.signal,
      })) === "ready";

    if (slot.reopening !== reopening) return;

    const wanted = reopening.positionMs < LIVE_RESTART_MS ? 0 : reopening.positionMs;

    if (wanted !== slot.startMs && !(ready && this.#reaches(slot, wanted))) {
      await this.#reopen(slot, reopening);

      return;
    }

    if (!ready) {
      const { error } = slot.element;

      if (error === null) this.#stopLoading(slot);
      await this.#settleFailure(slot, reopening, error, true);

      return;
    }

    slot.reopening = null;
    slot.retries = 0;

    const start = this.#startIn(slot, reopening.positionMs);

    if (start > 0) slot.element.currentTime = start / 1000;

    if (reopening.play) await this.#start(slot);
    else this.#emit({ type: "time", positionMs: this.#positionOf(slot) });
  }

  #stopLoading(slot: Slot): void {
    slot.live = false;
    slot.watch = null;
    slot.element.removeAttribute("src");
    slot.element.load();
  }

  #openAt(slot: Slot, url: string, startMs: number): void {
    slot.startMs = startMs;
    slot.live = false;
    slot.over = false;
    slot.watch = null;
    slot.element.src = url;
    slot.element.load();
  }

  async #start(slot: Slot): Promise<void> {
    try {
      await slot.element.play();
    } catch (error) {
      if (!(error instanceof DOMException)) throw error;

      if (error.name === "AbortError") return;

      if (error.name === "NotAllowedError") {
        this.#emit({
          type: "error",
          reason: "autoplay-blocked",
          message: "The browser blocked playback until you tap play",
        });

        return;
      }

      if (slot.element.error === null) {
        this.#emit({ type: "error", reason: "unsupported", message: error.message });
      }
    }
  }
}
