/**
 * The audio output seam. The provider decides what plays; an engine only turns URLs into sound.
 *
 * Engines:
 * - `MseEngine` (`mse-engine.ts`): fragmented MP4 (`fmp4-flac` / `fmp4-aac`) appended into one
 *   `SourceBuffer` with `timestampOffset` and encoder-delay trimming, for sample-accurate gapless
 *   playback. `load` resets the `MediaSource`, `preload` appends the next song's fragments after
 *   the current one, and the engine emits `advanced` when `currentTime` crosses the boundary.
 * - `HtmlAudioEngine` (`html-audio-engine.ts`): two `HTMLAudioElement`s, the next one preloaded and
 *   started from the `ended` event. Works everywhere; leaves a small gap between songs.
 *
 * The provider prefers `MseEngine` where MSE plays AAC in MP4 and falls back to HTML audio for
 * data saver, for browsers without MSE, and for the rest of the session after the MSE engine
 * fails to play a song.
 *
 * Engines never reject or throw for expected failures (network, decoding, autoplay policy); they
 * emit an `error` event with a `reason` and resolve.
 */

import type { PlayerEngine as ReportedEngine } from "@lar-media/contracts/diagnostics";

/** An engine's name in the player's diagnostics reports. */
export type EngineName = Extract<ReportedEngine, "mse" | "html-audio" | "avplayer" | "cast">;

/** Which of this device's own engines plays the audio. */
export type LocalEngineKind = "mse" | "html";

/**
 * Which engine plays the audio: one of this device's own, or `cast`, a Cast receiver this device
 * drives, which the player is handed rather than builds (`PlaybackController.castTo`).
 */
export type EngineKind = LocalEngineKind | "cast";

/**
 * One playable source: a stream URL with its ticket, plus what the engine needs
 * to schedule it.
 */
export interface EngineSource {
  readonly key: string;
  readonly url: string;
  readonly durationMs: number;
  /**
   * The URL is a finished file (a copy on this device): it has a length and seeks anywhere, so an
   * engine never needs to ask the media service whether it is ready. False for streams.
   */
  readonly finished: boolean;
  /** The URL answers with WebM (`opus-96`), whose length some browsers do not know at first. */
  readonly webm?: boolean;
}

/**
 * Why an engine failed:
 * - `network`: the stream could not be fetched (offline, HTTP error, media service down).
 * - `decode`: the bytes arrived but could not be decoded.
 * - `unsupported`: the browser rejected the source; it may be an HTTP error page or an
 *   unplayable format, so check the media service before blaming the format.
 * - `expired`: the media server refused the stream's ticket (`401`), which it does once the
 *   ticket has expired; a fresh ticket for the same song plays.
 * - `autoplay-blocked`: the browser refused to start audio without a user gesture.
 */
export type EngineErrorReason =
  | "network"
  | "decode"
  | "unsupported"
  | "expired"
  | "autoplay-blocked";

/** What an engine reports to its subscribers as playback changes. */
export type EngineEvent =
  | { readonly type: "playing" }
  | { readonly type: "paused" }
  | { readonly type: "waiting" }
  | { readonly type: "time"; readonly positionMs: number }
  /** The current source finished and the engine moved to the preloaded one without a gap. */
  | { readonly type: "advanced"; readonly key: string }
  /** The current source finished and nothing was preloaded. */
  | { readonly type: "ended" }
  | { readonly type: "error"; readonly message: string; readonly reason: EngineErrorReason };

/** A fresh observation of the current output, including a seek target still landing. */
export interface EnginePlayback {
  readonly positionMs: number;
  readonly playing: boolean;
}

/**
 * Plays one source at a time through an audio element. `MseEngine` plays gaplessly through Media
 * Source Extensions; `HtmlAudioEngine` is the plain HTML audio fallback.
 */
export interface PlayerEngine {
  /** What this engine is, as the player's diagnostics reports name it. */
  readonly name: EngineName;
  /**
   * Samples current output rather than replaying a possibly delayed event. It shows a `play` or
   * `pause` the engine took at once, before the event that reports it (ADR 0018).
   */
  samplePlayback(): EnginePlayback;
  /**
   * Replaces whatever is loaded and starts at `startMs`. Resolves once playback can begin. Loading
   * the preloaded source plays it from its preload; any other preload stays queued.
   */
  load(source: EngineSource, startMs: number, autoplay: boolean): Promise<void>;
  /**
   * Queues the next source so it starts without a gap when the current one ends, or drops the one
   * queued. A queued source stays across loads until this replaces or drops it, or `unload` runs.
   */
  preload(source: EngineSource | null): void;
  /** Starts or resumes output. Resolves once the browser allowed it to start. */
  play(): Promise<void>;
  /** Pauses output, keeping the position. */
  pause(): void;
  /**
   * Moves to `positionMs` in the current source. Reports `time` at `positionMs` at once, and never
   * the position it left after that, even while the seek is still landing.
   */
  seek(positionMs: number): void;
  /** Sets the output volume, from 0 to 1. */
  setVolume(volume: number): void;
  /**
   * Plays at `rate` times normal speed from now on, across loads and songs, keeping the pitch, so a
   * player following a group session's clock closes a small drift without a seek (ADR 0017). An
   * engine that cannot change its speed leaves this out, and the follower seeks instead.
   */
  setPlaybackRate?(rate: number): void;
  /** Stops output and releases the audio element and buffers. */
  unload(): void;
  /**
   * Primes idle audio output from inside a user gesture (a tap or click), so a `play()` that
   * follows later without one is allowed. iOS Safari only lets an audio element start on its own
   * after it was started inside a gesture once. Does nothing to output that is loaded or playing.
   */
  unlock?(): void;
  /** Calls `listener` with every engine event. Returns the unsubscribe function. */
  subscribe(listener: (event: EngineEvent) => void): () => void;
}
