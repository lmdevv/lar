import {
  MAX_PLAYBACK_RATE,
  MIN_PLAYBACK_RATE,
  ViewerAction,
} from "@lar-media/contracts/diagnostics";
import type { ClientDiagnosticsRequest, PlayerObservation } from "@lar-media/contracts/diagnostics";
import type { ClientCapabilities, SeekResponse } from "@lar-media/contracts/media-playback";
import { Milliseconds } from "@lar-media/contracts/units";
import { Playback, PlayerDiagnostics, ProgressReport, StallWatchdog } from "@lar-media/sdk/effect";
import { Data, Effect, Exit, Option, Result, Scope, Struct } from "effect";
import type { VideoMetadata, VideoPlayer, VideoPlayerEvents, VideoSource } from "expo-video";

import { nativeSubtitleUrl, refuseNativeSubtitles, watchNativeSubtitle } from "./airplay-subtitles";
import { StreamLifecycle } from "./app-state";
import type { AppStatus, HeldStream, LifecycleStep } from "./app-state";
import { capabilitiesOn } from "./capabilities";
import { bufferedAheadSeconds, playerErrorObservation, recoveryObservation } from "./diagnostics";
import {
  PlaybackStep,
  PlaybackStop,
  STOPPED_MESSAGE,
  afterPlaybackFailure,
  afterPlayerError,
  withoutFailedPath,
  isUnhonoured,
} from "./policy";
import type { PlayCommands, StartedPlay } from "./play-session";
import { lowerQuality, qualityRequest } from "./quality";
import type { QualityChoice } from "./quality";
import { clampSubtitleDelay } from "./subtitle-delay";
import { NATIVE_SEEKER, VideoPort, withinBuffer } from "./video-port";
import type { NativeVideo, StreamSeeker } from "./video-port";

/** Where the player's first stream comes from. */
export type PlaySource = Data.TaggedEnum<{
  /**
   * A start from `movies.play.start`: the player negotiates each stream with its ticket, from
   * `atMs`, with the audio track `audioStreamIndex` or the file's default.
   */
  Streamed: {
    readonly play: StartedPlay;
    readonly atMs: number;
    readonly audioStreamIndex: number | null;
  };
  /** A download kept on this iPhone, played from its file. */
  Kept: { readonly playback: Playback.Playback };
}>;

/** Constructors and matchers for `PlaySource`. */
export const PlaySource = Data.taggedEnum<PlaySource>();

/** How a start differs from the player's options. */
export interface StartChoice {
  /**
   * Whether the first stream plays once it loads, in place of the player's `play` option, as a
   * group session that is paused starts paused.
   */
  readonly play?: boolean;
}

/** Where the player stands. */
export type PlayerPhase = Data.TaggedEnum<{
  /** Negotiating and loading a stream, until its first frame (F08). */
  Preparing: {};
  /** The stream showed its first frame; buffering and pausing are the port's business. */
  Playing: {};
  /** Playback cannot go on without the viewer (F09, F13). */
  Stopped: { readonly stop: PlaybackStop };
}>;

/** Constructors and matchers for `PlayerPhase`. */
export const PlayerPhase = Data.taggedEnum<PlayerPhase>();

/** The events of expo-video's player the controller and its port follow. */
type StreamVideoEvents = Pick<
  VideoPlayerEvents,
  | "playingChange"
  | "statusChange"
  | "playToEnd"
  | "timeUpdate"
  | "outsidePress"
  | "sourceLoad"
  | "subtitleTrackChange"
  | "isExternalPlaybackActiveChange"
>;

/** The parts of expo-video's `VideoPlayer` the controller drives and its port reads. */
export interface StreamVideo extends NativeVideo {
  timeUpdateEventInterval: number;
  volume: number;
  staysActiveInBackground: boolean;
  showNowPlayingNotification: boolean;
  allowsExternalPlayback: boolean;
  readonly isExternalPlaybackActive: boolean;
  subtitleTrack: VideoPlayer["subtitleTrack"];
  release(): void;
  addListener<Name extends keyof StreamVideoEvents>(
    event: Name,
    listener: StreamVideoEvents[Name],
  ): { remove(): void };
}

/** Everything the player screen reads besides the port's own state. */
export interface PlayerSnapshot<Video extends StreamVideo = VideoPlayer> {
  readonly phase: PlayerPhase;
  readonly playback: Playback.Playback | null;
  /** The native player of the stream playing, for the video view. */
  readonly video: Video | null;
  /** The audio track playing, as an ffmpeg stream index. */
  readonly audioStreamIndex: number | null;
  /** The subtitle track shown, or null for none. */
  readonly subtitleId: string | null;
  /** Who draws the selected subtitles. Only the overlay uses the app's appearance settings. */
  readonly subtitleDelivery: "off" | "overlay" | "native" | "burn" | "unavailable";
  /** How much later than their file says text subtitles show, in milliseconds. */
  readonly subtitleDelayMs: number;
  /** Why a manual burn-in or unburn request could not be honoured, or null. */
  readonly subtitleBurnError: string | null;
  readonly quality: QualityChoice;
  readonly rate: number;
  /**
   * Playback stood still while meant to play and the player started its stream again, until the
   * new stream has played on.
   */
  readonly recovering: boolean;
}

interface SubtitleDelay {
  readonly trackId: string;
  readonly ms: number;
}

const RETIRE_AFTER_MS = 1_000;

const TIME_UPDATE_SECONDS = 0.25;

// A new AVPlayer can begin playing locally before the AirPlay route transfers to it.
const ROUTE_TRANSFER_MS = 5_000;

const STALLED_REASON = "Playback stood still while meant to play";

const monotonicNow = (): number => performance.now();

const STOPPED = PlaybackStop.Interrupted({ message: STOPPED_MESSAGE });

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Runs `effect` and returns its success or failure; defects and interruption become `null`. */
const runSdk = async <A, E>(effect: Effect.Effect<A, E>): Promise<Result.Result<A, E> | null> => {
  const exit = await Effect.runPromiseExit(Effect.result(effect));

  return Exit.isSuccess(exit) ? exit.value : null;
};

/** What the controller calls besides the media server. */
interface PlayerServices {
  /** `movies.play.report` of the signed-in person. */
  readonly report: PlayCommands["report"];
  /** Sends a batch of player diagnostics to the media server as the signed-in person. */
  readonly sendDiagnostics: (request: ClientDiagnosticsRequest) => Promise<void>;
}

/** What the controller needs from the screen. */
export interface PlayerControllerOptions<Video extends StreamVideo = VideoPlayer> {
  readonly services: PlayerServices;
  /** Makes the native player of a stream: expo-video's `createVideoPlayer`. */
  readonly createVideo: (source: VideoSource) => Video;
  /**
   * Start again at `positionMs` with a new `movies.play.start`, which takes a new ticket: the
   * session ended, the server refused the ticket as expired, or the app came back from the
   * background. `intentAt` is the play intent its startup counts from: the viewer's latest, unless
   * the old start played since. `play` says whether the new start plays or stays paused.
   */
  readonly onNewSession: (positionMs: number, intentAt: number | null, play: boolean) => void;
  /** The quality to start at, from App Settings' Streaming Quality. */
  readonly quality: QualityChoice;
  /** The initial playback speed to restore without logging a viewer change; defaults to `1`. */
  readonly rate?: number;
  /** A temporary data-saving quality to use for the next negotiation. */
  readonly qualityOverride?: () => QualityChoice | null;
  /**
   * When the viewer asked to play, in milliseconds since the epoch; startup stages count from it.
   * None for a start the player made on its own after one played.
   */
  readonly intentAt: number | null;
  /** Whether the first stream plays once it loads, or stays paused there. */
  readonly play: boolean;
  /** Whether playback follows a group session now, which its progress reports say. */
  readonly session: () => boolean;
  /**
   * Whether that session undoes this viewer's play now, as while it is paused and only the host
   * controls it. Defaults to never.
   */
  readonly refusesPlay?: () => boolean;
  /** Whether the app is in the background as the player opens, from `AppState.currentState`. */
  readonly background: boolean;
  /**
   * Whether the screen shows HDR as the player opens (`screenShowsHdr`), which its negotiations
   * declare (`capabilitiesOn`).
   */
  readonly hdrScreen: boolean;
  /** The Apple platform running this controller; defaults to `"ios"`. */
  readonly platform?: "ios" | "tvos";
  /** True on Apple TV 4K hardware (`isAppleTv4K(modelId)`); ignored on `"ios"`. */
  readonly tv4k?: boolean;
  /** Apple hardware identifier (such as `AppleTV5,3` or `iPhone15,2`) when known. */
  readonly deviceModel?: string | null | undefined;
}

/** Where playback was when the app went away and its stream stopped, or its start was deferred. */
interface Parked {
  readonly positionMs: number;
  readonly play: boolean;
  /** Start again on return; false for a player that had already stopped. */
  readonly restart: boolean;
}

/**
 * Plays one start's streams. Create it, `start` it, and `dispose` it.
 *
 * A streamed start takes one ticket from `movies.play.start`, and the controller never renews it
 * (ADR 0011): the media server continues a running stream past the ticket's expiry. When the
 * server answers that the session ended, or refuses an expired ticket for a new stream, the
 * controller asks the screen for a new start (`onNewSession`). The media service runs only a few
 * transcodes, so the controller stops its stream at once (`Playback.stopNow`) when it is disposed,
 * and when nobody watches or hears it while the app is away (`StreamLifecycle`): in the background
 * with no Picture in Picture and nothing playing.
 */
export class PlayerController<Video extends StreamVideo = VideoPlayer> {
  /** The player as the progress reporter and the diagnostics see it. */
  readonly port = new VideoPort();
  readonly #options: PlayerControllerOptions<Video>;
  #capabilities: ClientCapabilities;
  #begun = false;
  /** The streamed start's playback as the media server reads it; null for a kept download. */
  #started: Playback.Playback["started"] | null = null;
  /** The streamed start the progress reports name. */
  #reported: ProgressReport.ReportedStart | null = null;
  #reporting: ProgressReport.StopReporting | null = null;
  #kept: Playback.Playback | null = null;
  #startAtMs = 0;
  #playback: Playback.Playback | null = null;
  /** The player generation last stopped, so its stream is not stopped twice. */
  #stoppedGeneration = 0;
  /** The negotiation in flight, by its number; null when none is. */
  /**
   * The negotiation in flight: its number, and when it began on the stall watchdog's clock; null
   * when none is.
   */
  #negotiating: { readonly ticket: number; readonly sinceMs: number } | null = null;
  /**
   * AVPlayer's error for the loaded stream while a negotiation replacing it was in flight
   * (`#onPlayerError`), until a new player loads or that negotiation leaves this stream playing.
   */
  #heldError: { readonly message: string | undefined } | null = null;
  #parked: Parked | null = null;
  readonly #lifecycle: StreamLifecycle;
  #video: Video | null = null;
  #diagnostics: {
    readonly recorder: PlayerDiagnostics.Recorder;
    readonly scope: Scope.Closeable;
  } | null = null;
  readonly #videoSubscriptions = new Map<Video, { remove(): void }>();
  #generation = 0;
  #negotiation = 0;
  #recoveries = 0;
  /** Whether this start asks for the file's default audio in place of the track picked. */
  #audioGivenUp = false;
  #stallTimer: ReturnType<typeof setInterval> | undefined;
  #stallWatch: StallWatchdog.StallWatch = StallWatchdog.watching(0, monotonicNow());
  #external = false;
  #delay: SubtitleDelay | null = null;
  #loadedNative: { readonly id: string; readonly delayMs: number } | null = null;
  #subtitleSelectionRevision = 0;
  #loadedQuality: QualityChoice = "auto";
  #volume = 1;
  #seeks = 0;
  #generationStart = 0;
  #reloadedAfterError = false;
  #frameShown = false;
  #metadata: VideoMetadata = {};
  #disposed = false;
  #snapshot: PlayerSnapshot<Video> = {
    phase: PlayerPhase.Preparing(),
    playback: null,
    video: null,
    audioStreamIndex: null,
    subtitleId: null,
    subtitleDelivery: "off",
    subtitleDelayMs: 0,
    subtitleBurnError: null,
    quality: "auto",
    rate: 1,
    recovering: false,
  };
  readonly #listeners = new Set<() => void>();
  readonly #unsubscribePort: () => void;
  readonly #unsubscribePresses: () => void;

  constructor(options: PlayerControllerOptions<Video>) {
    this.#options = options;
    this.#capabilities = capabilitiesOn(
      options.hdrScreen,
      options.platform ?? "ios",
      options.tv4k ?? false,
    );
    this.#lifecycle = new StreamLifecycle(options.background, options.play);
    this.#snapshot = { ...this.#snapshot, quality: options.quality, rate: options.rate ?? 1 };
    this.#loadedQuality = options.quality;
    this.#unsubscribePort = this.port.subscribe((event) => {
      if (event === "playing") {
        this.#recoveries = 0;
        this.#reloadedAfterError = false;
        this.#followLifecycle(this.#lifecycle.playing(true, this.#holds()));
      } else if (event === "paused" || event === "ended") {
        this.#followLifecycle(this.#lifecycle.playing(false, this.#holds()));
      } else if (event === "seeked") {
        this.#moveStallWatch(this.port.positionMs());
      }
    });
    this.#unsubscribePresses = this.port.subscribePresses(({ kind, positionMs }) => {
      if (kind === "play" && options.refusesPlay?.() === true) return;

      this.#observe(
        PlayerDiagnostics.viewerActed(
          positionMs / 1000,
          kind === "play"
            ? ViewerAction.cases.Play.make({})
            : ViewerAction.cases.Pause.make({ by: "viewer" }),
        ),
      );
    });
  }

  #isDisposed(): boolean {
    return this.#disposed;
  }

  /** The current state; a new object after every change. */
  readonly getSnapshot = (): PlayerSnapshot<Video> => this.#snapshot;

  /** Calls `listener` after every change; returns the function that stops it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  };

  #update(change: Partial<PlayerSnapshot<Video>>): void {
    if (this.#disposed) return;

    const next = { ...this.#snapshot, ...change };
    const delay = this.#delay;

    this.#snapshot = {
      ...next,
      subtitleDelayMs:
        delay !== null &&
        delay.trackId === next.subtitleId &&
        (next.subtitleDelivery === "overlay" || next.subtitleDelivery === "native")
          ? delay.ms
          : 0,
    };

    for (const listener of this.#listeners) listener();
  }

  /**
   * Plays `source`, from where it starts; there is no resume prompt. A streamed start negotiates
   * its first stream here and reports its progress and what AVPlayer sees to the server.
   */
  start(source: PlaySource, choice: StartChoice = {}): void {
    if (this.#begun || this.#disposed) return;
    this.#begun = true;
    this.#update({ phase: PlayerPhase.Preparing() });

    const playing = choice.play ?? this.#options.play;

    if (playing) void this.port.play();

    PlaySource.$match(source, {
      Kept: ({ playback }) => {
        this.#kept = playback;
        this.#load(playback, playback.stream.startSeconds * 1000);
      },
      Streamed: ({ play, atMs, audioStreamIndex }) => {
        this.#started = play.started;
        this.#reported = play.start;
        this.#startAtMs = atMs;
        this.#diagnose();
        this.#update({ audioStreamIndex });

        // The start may answer after the app went away: then no stream opens until it is back.
        if (this.#lifecycle.started() === "negotiate") {
          void this.#renegotiate(atMs, { replacing: "first" });
        } else this.#parked = { positionMs: atMs, play: playing, restart: true };
      },
    });
    this.#watchForStalls();
  }

  /** Where playback is, or where the first stream will start before it loads. */
  #positionNow(): number {
    return this.#playback === null ? this.#startAtMs : this.port.positionMs();
  }

  /** Follows the app's state; see `StreamLifecycle`. */
  appStateChanged(status: AppStatus): void {
    // The system may end the app while it is away, without closing the player.
    if (status === "background") this.#diagnostics?.recorder.leave();
    this.#followLifecycle(this.#lifecycle.appState(status, this.#holds()));
  }

  /** Follows Picture in Picture opening and closing; see `StreamLifecycle`. */
  pictureInPictureChanged(active: boolean): void {
    this.#followLifecycle(this.#lifecycle.pictureInPicture(active, this.#holds()));
  }

  #followLifecycle(step: LifecycleStep): void {
    if (this.#disposed) return;

    if (step === "stop") this.#park();
    else if (step === "restart") this.#return();
  }

  #holds(): HeldStream {
    if (this.#started === null) return "none";

    if (this.#negotiating?.ticket === this.#negotiation) return "server";

    return this.#playback?.stream.streamId === undefined ? "none" : "server";
  }

  #park(): void {
    this.#parked = {
      positionMs: this.#positionNow(),
      play: this.port.wantsToPlay(),
      restart: !PlayerPhase.$is("Stopped")(this.#snapshot.phase),
    };
    // A negotiation in flight stops the stream it gets.
    this.#negotiation += 1;
    this.port.pause();
    this.#stopStream();
  }

  #return(): void {
    const parked = this.#parked;

    this.#parked = null;

    if (parked === null || !parked.restart) return;
    this.#options.onNewSession(parked.positionMs, null, parked.play);
  }

  /** Stops the current server stream at once, unless it was stopped already. */
  #stopStream(): void {
    const playback = this.#playback;

    if (playback === null || this.#generation === this.#stoppedGeneration) return;
    this.#stoppedGeneration = this.#generation;
    Playback.stopNow(playback);
  }

  /**
   * Starts the stream again where it stood when playback stands still while meant to play, and
   * stops with Retry when that does not help. AVPlayer raises no error when its stream vanishes,
   * nor while a segment arrives too slowly to play. On Auto the new stream fits the connection.
   */
  #watchForStalls(): void {
    this.#stallWatch = StallWatchdog.watching(this.port.positionMs(), monotonicNow());
    clearInterval(this.#stallTimer);
    this.#stallTimer = setInterval(() => {
      this.#checkStall();
    }, StallWatchdog.STALL_CHECK_MS);
  }

  #checkStall(): void {
    const [watch, verdict] = StallWatchdog.checked(this.#stallWatch, {
      atMs: monotonicNow(),
      positionMs: this.port.positionMs(),
      intended:
        this.#playback !== null &&
        this.#parked === null &&
        this.port.wantsToPlay() &&
        !this.port.getState().ended &&
        !PlayerPhase.$is("Stopped")(this.#snapshot.phase),
      loading: this.port.settling(),
      auto: this.#snapshot.quality === "auto",
      // AVPlayer does not say when an answer begins, so a late encoder looks like a slow link.
      service:
        this.#playback?.stream.mode.startsWith("transcode-") === true ? "unknown" : "answering",
      negotiatingSinceMs: this.#negotiating?.sinceMs ?? null,
    });

    this.#stallWatch = watch;

    StallWatchdog.StallVerdict.$match(verdict, {
      Wait: () => {
        if (watch.attempts === 0 && this.#snapshot.recovering) this.#update({ recovering: false });
      },
      Recover: () => {
        this.#update({ recovering: true });

        if (this.#snapshot.subtitleDelivery === "native" && this.#video?.status === "loading") {
          this.#burnAirPlayFallback();

          return;
        }

        void this.#follow(
          PlaybackStep.Renegotiate({ afterMs: 0 }),
          this.port.positionMs(),
          STALLED_REASON,
          "stalled",
        );
      },
      GiveUp: () => {
        this.#stop(STOPPED);
      },
    });
  }

  #diagnose(): void {
    const scope = Scope.makeUnsafe();

    const started = Effect.runSyncExit(
      Scope.provide(scope)(
        PlayerDiagnostics.reportDiagnostics(this.port, {
          platform: this.#options.platform ?? "ios",
          playback: () => Option.fromNullishOr(this.#playback),
          bufferedAheadSeconds: () =>
            this.#video === null ? 0 : bufferedAheadSeconds(this.#video),
          frames: () => Option.none(),
          send: this.#options.services.sendDiagnostics,
        }),
      ),
    );

    if (Exit.isSuccess(started)) {
      this.#diagnostics = { recorder: started.value, scope };

      if (this.#options.intentAt !== null) started.value.intent(this.#options.intentAt);
    }
  }

  #observe(observation: PlayerObservation): void {
    this.#diagnostics?.recorder.record(observation);
  }

  /**
   * Records `action` as what the viewer did at `positionSeconds`, the current position by default.
   */
  recordViewerAction(action: ViewerAction, positionSeconds = this.#positionNow() / 1000): void {
    if (this.#disposed) return;
    this.#observe(PlayerDiagnostics.viewerActed(positionSeconds, action));
  }

  #closeDiagnostics(): void {
    const diagnostics = this.#diagnostics;

    this.#diagnostics = null;

    if (diagnostics !== null) {
      diagnostics.recorder.close();
      void Effect.runPromiseExit(Scope.close(diagnostics.scope, Exit.void));
    }
  }

  /** Names what plays on the lock screen and in Control Center, from the next stream on. */
  setMetadata(metadata: VideoMetadata): void {
    this.#metadata = metadata;
  }

  /** Moves playback to `positionMs`, as the viewer asked. */
  seek(positionMs: number, options?: { readonly record?: boolean }): void {
    if (options?.record !== false) {
      this.recordViewerAction(PlayerDiagnostics.seekAction(positionMs / 1000));
    }

    this.#seeks += 1;
    this.port.seek(positionMs);
  }

  /** A seek moves the playhead without proving that the recovered stream can play. */
  #moveStallWatch(positionMs: number): void {
    const watch = this.#stallWatch;

    if (watch.recoveredAtMs === null) return;
    const here = { positionMs, atMs: monotonicNow() };

    this.#stallWatch = {
      ...watch,
      moved: here,
      checked: here,
      still: [],
      recoveredAtMs: positionMs,
    };
  }

  #load(
    playback: Playback.Playback,
    positionMs: number,
    options: { readonly keepBurnError?: boolean; readonly quality?: QualityChoice } = {},
  ): void {
    const generation = ++this.#generation;
    const { stream } = playback;

    this.#heldError = null;

    if (options.quality !== undefined) this.#loadedQuality = options.quality;

    const { subtitleId, subtitleDelivery, subtitleDelayMs } = this.#snapshot;
    const native = subtitleDelivery === "native" && subtitleId !== null && stream.mode !== "direct";

    this.#loadedNative = native ? { id: subtitleId, delayMs: subtitleDelayMs } : null;

    const video = this.#options.createVideo({
      uri: native ? nativeSubtitleUrl(stream.url, subtitleId, subtitleDelayMs) : stream.url,
      contentType: stream.mode === "direct" ? "auto" : "hls",
      metadata: this.#metadata,
    });

    // Set while the source loads, so AVPlayer applies it before asking for any media.
    video.currentTime = positionMs / 1000;
    video.timeUpdateEventInterval = TIME_UPDATE_SECONDS;
    video.volume = this.#volume;
    video.playbackRate = this.#snapshot.rate;
    video.staysActiveInBackground = true;
    video.showNowPlayingNotification = true;
    video.allowsExternalPlayback = true;

    const statusChanges = video.addListener("statusChange", ({ status, error }) => {
      if (generation !== this.#generation) return;

      if (status === "error") this.#onPlayerError(error?.message);
    });

    const sourceLoads = video.addListener("sourceLoad", () => {
      if (generation === this.#generation && stream.mode !== "direct") {
        this.#diagnostics?.recorder.reached("manifestLoaded");
      }
    });

    // Disconnecting between players can leave the replacement local without a route event.
    let transfer: ReturnType<typeof setTimeout> | undefined;

    const playing = video.addListener("playingChange", ({ isPlaying }) => {
      clearTimeout(transfer);

      if (!isPlaying || !this.#external || video.isExternalPlaybackActive) return;

      transfer = setTimeout(() => {
        if (generation === this.#generation && !video.isExternalPlaybackActive)
          this.#routeChanged(false);
      }, ROUTE_TRANSFER_MS);
    });

    const route = video.addListener(
      "isExternalPlaybackActiveChange",
      ({ isExternalPlaybackActive }) => {
        if (generation === this.#generation) this.#routeChanged(isExternalPlaybackActive);
      },
    );

    const unwatch = native
      ? watchNativeSubtitle(video, () => {
          if (generation === this.#generation && this.#snapshot.subtitleId === subtitleId)
            this.#burnAirPlayFallback();
        })
      : this.#options.platform === "tvos"
        ? refuseNativeSubtitles(video)
        : undefined;

    this.#videoSubscriptions.set(video, {
      remove: () => {
        clearTimeout(transfer);
        playing.remove();
        route.remove();
        unwatch?.();
        statusChanges.remove();
        sourceLoads.remove();
      },
    });

    const previous = this.#video;

    this.#video = video;
    this.#playback = playback;
    this.#generationStart = positionMs / 1000;
    this.port.attach(video, {
      positionMs,
      durationMs:
        playback.started.file.probe.durationMs > 0 ? playback.started.file.probe.durationMs : null,
      seeker: stream.mode === "direct" ? NATIVE_SEEKER : this.#hlsSeeker(),
    });
    // The port must stop listening to the old video before its pause can look like a viewer action.
    this.#retire(previous);
    this.#update({
      video,
      playback,
      audioStreamIndex: stream.audio?.streamIndex ?? null,
      subtitleBurnError: options.keepBurnError === true ? this.#snapshot.subtitleBurnError : null,
    });
    this.#observe(PlayerDiagnostics.attached(playback, "avplayer", this.#options.deviceModel));

    if (video.isExternalPlaybackActive) this.#routeChanged(true);

    if (subtitleDelivery === "native" && !native) this.#burnAirPlayFallback();
  }

  #retire(video: Video | null): void {
    if (video === null) return;

    this.#videoSubscriptions.get(video)?.remove();
    this.#videoSubscriptions.delete(video);
    video.pause();
    setTimeout(() => {
      video.release();
    }, RETIRE_AFTER_MS);
  }

  /**
   * The video view showed the stream's first frame: Preparing gives way to the video. AVPlayer's
   * ready state comes too early for that, before a transcode has produced a picture.
   */
  showedFrame(): void {
    this.#frameShown = true;
    this.#diagnostics?.recorder.reached("firstFrame");

    if (PlayerPhase.$is("Preparing")(this.#snapshot.phase)) {
      this.#update({ phase: PlayerPhase.Playing() });
    }
  }

  /**
   * Follows AVPlayer's error for the loaded stream. While a negotiation that replaces it is in
   * flight the error is held: the media service ends a stream it replaces, so its pending requests
   * fail then, and the new stream is on its way. A new player drops it; a negotiation that leaves
   * this stream playing follows it (`#followHeldError`).
   */
  #onPlayerError(message: string | undefined): void {
    const playback = this.#playback;

    if (playback === null) return;

    if (this.#negotiating !== null) {
      this.#heldError ??= { message };

      return;
    }

    if (this.#snapshot.subtitleDelivery === "native") {
      this.#observe(playerErrorObservation(message));
      this.#burnAirPlayFallback();

      return;
    }

    const observed = playerErrorObservation(message);
    const step = afterPlayerError(playback.stream, this.#reloadedAfterError);

    this.#observe(observed);

    if (PlaybackStep.$is("ReloadPlaylist")(step)) this.#reloadedAfterError = true;
    void this.#follow(step, this.port.positionMs(), message ?? "AVPlayer failed");
  }

  /** Follows the error held while a negotiation was in flight, which was the stream's own. */
  #followHeldError(): void {
    const held = this.#heldError;

    this.#heldError = null;

    if (held !== null) this.#onPlayerError(held.message);
  }

  /** Subtitle edits change playback while a seek is pending, without replacing the player. */
  #currentPlayback(generation: number, ticket: number): Playback.Playback | null {
    return this.#disposed || generation !== this.#generation || ticket !== this.#negotiation
      ? null
      : this.#playback;
  }

  #hlsSeeker(): StreamSeeker {
    return {
      reaches: (positionMs) => {
        const video = this.#video;

        return (
          video !== null &&
          withinBuffer(
            video.currentTime,
            video.bufferedPosition,
            this.#generationStart,
            positionMs / 1000,
          )
        );
      },
      move: async (positionMs, signal) => {
        const playback = this.#playback;

        if (playback === null) return;

        this.#moveStallWatch(positionMs);
        const ticket = this.#negotiation;
        const generation = this.#generation;

        const moved = await runSdk(Playback.seekStream(playback, Milliseconds.make(positionMs)));
        const current = this.#currentPlayback(generation, ticket);

        if (signal.aborted || current === null) return;

        if (moved === null) {
          await this.#follow(
            PlaybackStep.Renegotiate({ afterMs: 0 }),
            positionMs,
            "The seek could not reach the media service",
          );

          return;
        }

        if (Result.isFailure(moved)) {
          await this.#follow(
            afterPlaybackFailure(moved.failure),
            positionMs,
            moved.failure.message,
          );

          return;
        }

        this.#moveTo(current, moved.success, positionMs);
      },
    };
  }

  #moveTo(
    playback: Playback.Playback,
    moved: Option.Option<SeekResponse>,
    positionMs: number,
  ): void {
    if (Option.isNone(moved) || moved.value.generation === playback.stream.generation) {
      this.#generationStart = positionMs / 1000;

      if (this.#video !== null) this.#video.currentTime = positionMs / 1000;

      return;
    }

    this.#load(Playback.inGeneration(playback, moved.value), positionMs);
  }

  /**
   * Takes the recovery `step` from `positionMs`; a renegotiation reports `replacing` as why the
   * stream is replaced.
   */
  async #follow(
    step: PlaybackStep,
    positionMs: number,
    reason: string,
    replacing: Playback.Replacing = "other",
  ): Promise<void> {
    if (this.#disposed || this.#parked !== null) return;

    const recovery = recoveryObservation(step, reason);

    if (Option.isSome(recovery)) this.#observe(recovery.value);

    if (PlaybackStep.$is("Stop")(step)) return this.#stop(step.stop);

    this.#recoveries += 1;

    if (this.#recoveries > Playback.MAX_RECOVERIES) return this.#stop(STOPPED);

    const kept = this.#kept;

    // A kept download has no stream to negotiate: AVPlayer opens its file again.
    if (kept !== null) return this.#load(kept, positionMs);

    if (PlaybackStep.$is("NewSession")(step)) {
      this.#options.onNewSession(
        positionMs,
        Option.getOrNull(
          Option.flatMap(Option.fromNullishOr(this.#diagnostics), ({ recorder }) =>
            recorder.intentAt(),
          ),
        ),
        this.port.wantsToPlay(),
      );

      return;
    }

    const playback = this.#playback;

    if (playback === null) {
      if (PlaybackStep.$is("Renegotiate")(step)) await sleep(step.afterMs);

      return this.#renegotiate(positionMs, { replacing });
    }

    return PlaybackStep.$match(step, {
      Stop: () => Promise.resolve(),
      NewSession: () => Promise.resolve(),
      ReloadPlaylist: () => this.#reloadPlaylist(playback, positionMs),
      TryAnotherWay: () => {
        const narrower = withoutFailedPath(this.#capabilities, playback.stream);

        if (narrower === null) {
          this.#stop(PlaybackStop.Unsupported());

          return Promise.resolve();
        }

        this.#capabilities = narrower;

        return this.#renegotiate(positionMs);
      },
      Renegotiate: async ({ afterMs }) => {
        await sleep(afterMs);

        return this.#renegotiate(positionMs, { replacing });
      },
    });
  }

  async #reloadPlaylist(playback: Playback.Playback, positionMs: number): Promise<void> {
    const ticket = this.#negotiation;
    const generation = this.#generation;

    const moved = await runSdk(Playback.seekStream(playback, Milliseconds.make(positionMs)));
    const current = this.#currentPlayback(generation, ticket);

    if (current === null) return;

    if (moved !== null && Result.isSuccess(moved)) {
      // A reload after an error needs a fresh player even in the same generation.
      const next = Option.getOrNull(moved.success);

      this.#load(next === null ? current : Playback.inGeneration(current, next), positionMs);

      return;
    }

    return this.#renegotiate(positionMs);
  }

  #stop(stop: PlaybackStop): void {
    this.#negotiation += 1;
    this.port.pause();
    this.#update({ phase: PlayerPhase.Stopped({ stop }), recovering: false });
  }

  get #burnIn(): string | null {
    return this.#snapshot.subtitleDelivery === "burn" ? this.#snapshot.subtitleId : null;
  }

  #choices(replacing: Playback.Replacing): Playback.StreamChoices {
    return {
      ...qualityRequest(this.#options.qualityOverride?.() ?? this.#snapshot.quality, replacing),
      burnInSubtitle: Option.fromNullishOr(this.#burnIn),
    };
  }

  /**
   * Negotiates a stream of the current start at `positionMs` with its ticket, which the media
   * server never needs renewed for a running stream. A ticket it refuses as expired leads to a new
   * start (`afterPlaybackFailure`). After a stall, the answer tells the stall watchdog whether the
   * stream changed.
   */
  async #renegotiate(
    positionMs: number,
    options: {
      /**
       * For a negotiation the viewer asked for (another track, quality, or picture subtitle):
       * undoes the choice when the service cannot honour it, and the current stream plays on.
       */
      readonly revert?: () => void;
      /** Why the stream is replaced, which a request on Auto reports; `other` by default. */
      readonly replacing?: Playback.Replacing;
      /** Keep an existing manual burn-in error notice when the replacement loads. */
      readonly keepBurnError?: boolean;
    } = {},
  ): Promise<void> {
    const { revert, replacing = "other", keepBurnError = false } = options;
    const started = this.#started;

    if (started === null || this.#disposed || this.#parked !== null) return;

    const ticket = ++this.#negotiation;
    const seeks = this.#seeks;
    const chosenQuality = this.#snapshot.quality;

    const negotiating = { ticket, sinceMs: monotonicNow() };

    this.#negotiating = negotiating;

    const negotiated = await runSdk(
      Playback.negotiate(
        started,
        this.#snapshot.subtitleDelivery === "native"
          ? Struct.evolve(this.#capabilities, { containers: () => [] })
          : this.#capabilities,
        Milliseconds.make(Math.max(0, positionMs)),
        Option.fromNullishOr(this.#audioGivenUp ? null : this.#snapshot.audioStreamIndex),
        this.#choices(replacing),
      ),
    );

    if (this.#negotiating === negotiating) this.#negotiating = null;

    const fresh: Playback.Playback | null =
      negotiated !== null && Result.isSuccess(negotiated)
        ? { started, stream: negotiated.success }
        : null;

    if (this.#isDisposed() || ticket !== this.#negotiation) {
      if (fresh !== null) this.#stopUnused(fresh);

      return;
    }

    // A seek since the asking asks again from where it went, and replaces the stream for the seek.
    if (seeks !== this.#seeks) {
      if (fresh !== null) this.#stopUnused(fresh);

      await this.#renegotiate(this.#positionNow(), { ...options, replacing: "other" });

      return;
    }

    if (negotiated === null) {
      this.#stop(STOPPED);

      return;
    }

    if (Result.isFailure(negotiated) && isUnhonoured(negotiated.failure)) {
      if (revert !== undefined) {
        revert();
        // The service kept the stream, so an error it had meanwhile was its own.
        this.#followHeldError();

        return;
      }

      if (this.#dropChoices()) {
        await this.#renegotiate(positionMs, { replacing });

        return;
      }
    }

    if (Result.isFailure(negotiated)) {
      const step = afterPlaybackFailure(negotiated.failure);

      const givesUp = PlaybackStep.$is("Stop")(step) || this.#recoveries >= Playback.MAX_RECOVERIES;

      // Before anything plays, the file's default audio is better than no film.
      if (
        givesUp &&
        !this.#audioGivenUp &&
        isUnhonoured(negotiated.failure) &&
        this.#playback === null &&
        this.#snapshot.audioStreamIndex !== null
      ) {
        this.#audioGivenUp = true;
        await this.#renegotiate(positionMs, { replacing });

        return;
      }

      await this.#follow(step, positionMs, negotiated.failure.message, replacing);

      return;
    }

    const replaced = this.#playback;

    if (replacing === "stalled" && replaced !== null) {
      this.#stallWatch = StallWatchdog.answered(
        this.#stallWatch,
        replaced.stream,
        negotiated.success,
      );
    }

    this.#audioGivenUp = false;
    this.#diagnostics?.recorder.reached("negotiated");
    this.#startReporting();
    this.#load({ started, stream: negotiated.success }, positionMs, {
      keepBurnError,
      quality: chosenQuality,
    });
  }

  /** Stops a stream negotiated for a player that no longer wants it, at once. */
  #stopUnused(playback: Playback.Playback): void {
    Playback.stopNow(playback);
  }

  #startReporting(): void {
    const reported = this.#reported;

    if (reported === null || this.#reporting !== null) return;
    this.#reporting = ProgressReport.reportProgress(
      this.#options.services.report,
      reported,
      this.port,
      { session: this.#options.session },
    );
  }

  /** Gives up a choice the service refused, and says whether there was one to give up. */
  #dropChoices(): boolean {
    if (this.#snapshot.quality === "auto" && this.#burnIn === null) return false;

    const burnId = this.#burnIn;

    if (burnId === null) {
      this.#update({ quality: "auto", subtitleBurnError: null });

      return true;
    }

    const track = this.#playback?.stream.subtitles.find((candidate) => candidate.id === burnId);

    if (track !== undefined && !Playback.needsSubtitleBurnIn(track)) {
      this.#update({
        quality: "auto",
        subtitleId: burnId,
        subtitleDelivery: this.#external
          ? this.#kept === null
            ? "native"
            : "unavailable"
          : "overlay",
        subtitleBurnError: null,
      });

      return true;
    }

    this.#update({
      quality: "auto",
      subtitleId: null,
      subtitleDelivery: "off",
      subtitleBurnError: null,
    });

    return true;
  }

  #clientDelivery(): "overlay" | "native" | "unavailable" {
    return this.#external ? (this.#kept === null ? "native" : "unavailable") : "overlay";
  }

  /**
   * Reconciles optimistic subtitle, audio, and quality choices against the actually loaded stream
   * (`this.#playback`) and live output route after a server refusal (`isUnhonoured`).
   */
  #reconcileLoadedChoices(
    options: {
      readonly fallbackSubtitleId?: string | null;
      readonly fallbackDelivery?: PlayerSnapshot["subtitleDelivery"];
      readonly delayBefore?: SubtitleDelay | null;
      readonly burnError?: string | null;
    } = {},
  ): void {
    const current = this.#playback;

    if (current === null) return;

    const audioStreamIndex = current.stream.audio?.streamIndex ?? null;
    const quality = this.#loadedQuality;
    const burned = current.stream.burnedInSubtitle ?? null;
    const burnError = options.burnError ?? null;

    if (burned !== null) {
      if (
        options.delayBefore !== null &&
        options.delayBefore !== undefined &&
        burned === options.delayBefore.trackId &&
        this.#delay?.trackId !== options.delayBefore.trackId
      ) {
        this.#delay = options.delayBefore;
      }

      this.#update({
        audioStreamIndex,
        quality,
        subtitleId: burned,
        subtitleDelivery: "burn",
        subtitleBurnError: burnError,
      });

      return;
    }

    const candidateId =
      options.fallbackSubtitleId !== undefined
        ? options.fallbackSubtitleId
        : this.#snapshot.subtitleId;

    const track =
      candidateId === null
        ? undefined
        : current.stream.subtitles.find((candidate) => candidate.id === candidateId);

    const nextId = track !== undefined && !Playback.needsSubtitleBurnIn(track) ? track.id : null;

    if (
      options.delayBefore !== null &&
      options.delayBefore !== undefined &&
      nextId === options.delayBefore.trackId &&
      this.#delay?.trackId !== options.delayBefore.trackId
    ) {
      this.#delay = options.delayBefore;
    }

    if (nextId === null) {
      this.#update({
        audioStreamIndex,
        quality,
        subtitleId: null,
        subtitleDelivery: "off",
        subtitleBurnError: burnError,
      });

      if (this.#loadedNative !== null) {
        this.#load(current, this.#positionNow(), { keepBurnError: burnError !== null });
      }

      return;
    }

    const delivery =
      this.#external && options.fallbackDelivery === "unavailable"
        ? "unavailable"
        : this.#clientDelivery();

    if (delivery === "native") {
      if (current.stream.mode !== "direct") {
        const delayMs = this.#delay?.trackId === nextId ? this.#delay.ms : 0;

        const alreadyLoaded =
          this.#loadedNative !== null &&
          this.#loadedNative.id === nextId &&
          this.#loadedNative.delayMs === delayMs;

        this.#update({
          audioStreamIndex,
          quality,
          subtitleId: nextId,
          subtitleDelivery: "native",
          subtitleBurnError: burnError,
        });

        if (!alreadyLoaded) {
          this.#load(current, this.#positionNow(), { keepBurnError: burnError !== null });
        }

        return;
      }

      this.#update({
        audioStreamIndex,
        quality,
        subtitleId: nextId,
        subtitleDelivery: "overlay",
        subtitleBurnError: burnError,
      });
      this.#deliverSubtitle(nextId, "native", {
        manual: false,
        keepBurnError: burnError !== null,
      });

      return;
    }

    this.#update({
      audioStreamIndex,
      quality,
      subtitleId: nextId,
      subtitleDelivery: delivery,
      subtitleBurnError: burnError,
    });

    if (this.#loadedNative !== null) {
      this.#load(current, this.#positionNow(), { keepBurnError: burnError !== null });
    }
  }

  /** Switches to another audio track by renegotiating with it. */
  selectAudio(streamIndex: number): void {
    const before = this.#snapshot.audioStreamIndex;

    if (streamIndex === before) return;

    const language = this.#playback?.started.file.probe.audio.find(
      (track) => track.index === streamIndex,
    )?.language;

    this.recordViewerAction(PlayerDiagnostics.audioTrackAction(streamIndex, language));
    this.#audioGivenUp = false;
    this.#update({ audioStreamIndex: streamIndex });
    void this.#renegotiate(this.#positionNow(), {
      revert: () => {
        this.#reconcileLoadedChoices();
      },
    });
  }

  /** Ignore a late response after switching editions. */
  updateSubtitle(change: Playback.SubtitleChange): void {
    const playback = this.#playback;

    if (playback === null || String(playback.started.file.id) !== change.fileId) return;
    this.#playback = {
      ...playback,
      stream: Playback.updatedSubtitles(playback.started, playback.stream, change),
    };
    this.#update({ playback: this.#playback });

    if ("track" in change) this.selectSubtitle(change.track.id);
    else if (this.#snapshot.subtitleId === change.remove)
      this.selectSubtitle(null, { record: false });
  }

  #routeChanged(external: boolean): void {
    if (
      this.#external === external ||
      this.#disposed ||
      PlayerPhase.$is("Stopped")(this.#snapshot.phase)
    )
      return;
    this.#external = external;

    const { subtitleId, subtitleDelivery } = this.#snapshot;

    if (subtitleId === null) return;

    const track = this.#playback?.stream.subtitles.find((candidate) => candidate.id === subtitleId);

    if (track === undefined || Playback.needsSubtitleBurnIn(track)) return;

    if (external) {
      if (subtitleDelivery === "burn") return;
      this.#deliverSubtitle(subtitleId, this.#kept === null ? "native" : "unavailable");

      return;
    }

    this.#deliverSubtitle(subtitleId, "overlay");
  }

  /**
   * Applies the viewer's subtitle track to the current output. Pass `{ burnIn: true }` to start a
   * plain text track burned into the video, and `{ record: false }` when the viewer did not choose
   * it, as when remembered preferences apply or the track is gone.
   */
  selectSubtitle(
    id: string | null,
    options?: { readonly burnIn?: boolean; readonly record?: boolean },
  ): void {
    if (id === this.#snapshot.subtitleId && options?.burnIn === undefined) {
      if (this.#snapshot.subtitleBurnError !== null) this.#update({ subtitleBurnError: null });

      return;
    }

    const delayBefore = this.#delay;
    const track = this.#playback?.stream.subtitles.find((candidate) => candidate.id === id);

    if (options?.record !== false && this.#playback !== null) {
      this.recordViewerAction(PlayerDiagnostics.subtitlesAction(track ?? null));
    }

    if (track === undefined) {
      this.#deliverSubtitle(null, "off", { delayBefore });

      return;
    }

    if (Playback.needsSubtitleBurnIn(track)) {
      this.#deliverSubtitle(id, "burn", { delayBefore });

      return;
    }

    if (id !== this.#delay?.trackId) this.#delay = null;

    if (options?.burnIn === true && this.#kept === null) {
      this.#deliverSubtitle(id, "burn", { delayBefore });

      return;
    }

    if (!this.#external) {
      this.#deliverSubtitle(id, "overlay", { delayBefore });

      return;
    }

    this.#deliverSubtitle(id, this.#kept === null ? "native" : "unavailable", { delayBefore });
  }

  /**
   * Switches the active text subtitle track between server-side burn-in and client delivery
   * (local overlay or AirPlay native subtitles). Returns `false` when no toggleable text track is
   * active, playback is offline, or the requested delivery is already active.
   */
  setSubtitleBurnIn(burn: boolean): boolean {
    if (this.#playback === null || this.#disposed || this.#parked !== null || this.#kept !== null) {
      return false;
    }

    const track = this.#playback.stream.subtitles.find(
      (candidate) => candidate.id === this.#snapshot.subtitleId,
    );

    if (track === undefined || Playback.needsSubtitleBurnIn(track)) return false;

    if (burn) {
      if (this.#snapshot.subtitleDelivery === "burn") return false;
      this.recordViewerAction(ViewerAction.cases.SubtitleBurnIn.make({ on: true }));
      this.#deliverSubtitle(track.id, "burn", { manual: true });

      return true;
    }

    if (this.#snapshot.subtitleDelivery !== "burn") return false;
    this.recordViewerAction(ViewerAction.cases.SubtitleBurnIn.make({ on: false }));
    this.#deliverSubtitle(track.id, this.#external ? "native" : "overlay", { manual: true });

    return true;
  }

  #burnAirPlayFallback(delayBefore: SubtitleDelay | null = null): void {
    const { subtitleId, subtitleDelivery } = this.#snapshot;

    if (subtitleDelivery === "native") {
      this.#deliverSubtitle(subtitleId, "burn", { manual: false, delayBefore });
    }
  }

  #deliverSubtitle(
    id: string | null,
    delivery: PlayerSnapshot["subtitleDelivery"],
    options?: {
      readonly manual?: boolean;
      readonly delayBefore?: SubtitleDelay | null;
      readonly keepBurnError?: boolean;
    },
  ): void {
    const playback = this.#playback;
    const { subtitleId, subtitleDelivery } = this.#snapshot;

    if (playback === null || this.#disposed || this.#parked !== null) return;

    if (id === subtitleId && delivery === subtitleDelivery) {
      if (this.#snapshot.subtitleBurnError !== null && options?.keepBurnError !== true) {
        this.#update({ subtitleBurnError: null });
      }

      return;
    }

    const selectionRevision = ++this.#subtitleSelectionRevision;

    this.#update({
      subtitleId: id,
      subtitleDelivery: delivery,
      subtitleBurnError: options?.keepBurnError === true ? this.#snapshot.subtitleBurnError : null,
    });

    const burning =
      delivery === "burn" ||
      subtitleDelivery === "burn" ||
      playback.stream.burnedInSubtitle !== undefined;

    const native = delivery === "native" || subtitleDelivery === "native";

    if (!burning && !native) return;

    const position = this.#positionNow();

    const canReuseGeneration =
      !burning &&
      playback.stream.mode !== "direct" &&
      this.#negotiating === null &&
      !this.port.moving;

    if (canReuseGeneration) {
      this.#load(playback, position, { keepBurnError: options?.keepBurnError === true });

      return;
    }

    const manual = options?.manual === true;
    const delayBefore = options?.delayBefore ?? null;
    const keepBurnError = options?.keepBurnError === true;

    void this.#renegotiate(position, {
      keepBurnError,
      revert: () => {
        const current = this.#playback;

        if (current === null) return;

        const burned = current.stream.burnedInSubtitle ?? null;

        if (this.#subtitleSelectionRevision !== selectionRevision) {
          if (burned === null) {
            this.#update({
              audioStreamIndex: current.stream.audio?.streamIndex ?? null,
              quality: this.#loadedQuality,
              subtitleBurnError: null,
            });

            if (this.#loadedNative !== null && this.#snapshot.subtitleDelivery !== "native") {
              this.#load(current, this.#positionNow());
            }

            return;
          }

          this.#reconcileLoadedChoices({ delayBefore });

          return;
        }

        if (delivery === "native") {
          if (burned === id || manual) {
            this.#reconcileLoadedChoices({
              fallbackSubtitleId: id,
              fallbackDelivery: subtitleDelivery,
              delayBefore,
              burnError:
                manual && burned === id ? "Couldn’t switch back to AirPlay subtitles" : null,
            });

            return;
          }

          this.#burnAirPlayFallback(delayBefore);

          return;
        }

        if (burned !== null) {
          this.#reconcileLoadedChoices({
            delayBefore,
            burnError:
              manual && delivery !== "burn" ? "Couldn’t switch back to player subtitles" : null,
          });

          return;
        }

        if (
          delivery === "burn" &&
          id === subtitleId &&
          subtitleDelivery === "native" &&
          !manual &&
          this.#external
        ) {
          this.#update({
            audioStreamIndex: current.stream.audio?.streamIndex ?? null,
            quality: this.#loadedQuality,
            subtitleId: id,
            subtitleDelivery: "unavailable",
            subtitleBurnError: null,
          });
          this.#load(current, this.#positionNow());

          return;
        }

        const requestedTrack =
          id === null
            ? undefined
            : current.stream.subtitles.find((candidate) => candidate.id === id);

        const fallbackSubtitleId =
          id === null ||
          (requestedTrack !== undefined && !Playback.needsSubtitleBurnIn(requestedTrack))
            ? id
            : subtitleId;

        this.#reconcileLoadedChoices({
          fallbackSubtitleId,
          fallbackDelivery: subtitleDelivery,
          delayBefore,
          burnError:
            manual && delivery === "burn" ? "Couldn’t burn subtitles into the video" : null,
        });
      },
    });
  }

  /** Shows the text subtitles `delayMs` later than their file says (earlier when negative). */
  setSubtitleDelay(delayMs: number): void {
    const { subtitleId } = this.#snapshot;

    if (subtitleId === null || this.#snapshot.subtitleDelivery !== "overlay") return;

    const clamped = clampSubtitleDelay(delayMs);

    if (clamped !== this.#snapshot.subtitleDelayMs) {
      this.recordViewerAction(ViewerAction.cases.SubtitleDelay.make({ delayMs: clamped }));
    }

    this.#delay = { trackId: subtitleId, ms: clamped };
    this.#update({});
  }

  /** Plays at `quality` from here on, renegotiating when it changes. */
  selectQuality(quality: QualityChoice): void {
    const before = this.#snapshot.quality;

    if (quality === before) return;

    this.recordViewerAction(ViewerAction.cases.Quality.make({ choice: quality }));
    this.#update({ quality });
    void this.#renegotiate(this.#positionNow(), {
      revert: () => {
        this.#reconcileLoadedChoices();
      },
    });
  }

  /** Plays at `rate` times normal speed. */
  setRate(rate: number): void {
    if (
      rate !== this.#snapshot.rate &&
      Number.isFinite(rate) &&
      rate >= MIN_PLAYBACK_RATE &&
      rate <= MAX_PLAYBACK_RATE
    ) {
      this.recordViewerAction(ViewerAction.cases.Speed.make({ rate }));
    }

    this.port.setPlaybackRate(rate);
    this.#update({ rate });
  }

  /** Sets the app's own volume, from 0 to 1, for this and every later stream. */
  setVolume(volume: number): void {
    this.#volume = Math.min(1, Math.max(0, volume));

    if (this.#video !== null) this.#video.volume = this.#volume;
  }

  /**
   * Tries again from where playback stopped (F09 Retry, F13 Try Again), with the current start's
   * ticket; one the server refuses as expired leads to a new start.
   */
  retry(): void {
    this.recordViewerAction(ViewerAction.cases.Retry.make({}));
    this.#retry();
  }

  /** Tries again below the quality that played (F09 Try Lower Quality). */
  tryLowerQuality(): void {
    const height = this.#playback?.stream.video.height ?? 0;

    this.recordViewerAction(ViewerAction.cases.LowerQuality.make({}));
    this.#update({ quality: lowerQuality(height) ?? "480p" });
    this.#retry();
  }

  #retry(): void {
    this.#recoveries = 0;
    this.#audioGivenUp = false;
    this.#update({
      phase: this.#frameShown ? PlayerPhase.Playing() : PlayerPhase.Preparing(),
      recovering: false,
    });

    const positionMs = this.#positionNow();

    this.#stallWatch = StallWatchdog.watching(positionMs, monotonicNow());
    this.#diagnostics?.recorder.intent();
    void this.port.play();

    const kept = this.#kept;

    if (kept !== null) {
      this.#load(kept, positionMs);

      return;
    }

    void this.#renegotiate(positionMs);
  }

  /**
   * Stops playback, reports where it stopped, stops the server stream at once so its transcode slot
   * is free, and lets the native players go.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#lifecycle.close();
    clearInterval(this.#stallTimer);
    this.#unsubscribePort();
    this.#unsubscribePresses();

    // The last report reads the port's position, which disposing it freezes.
    const reporting = this.#reporting;

    this.#reporting = null;

    if (reporting !== null) void reporting();
    this.#closeDiagnostics();
    this.#stopStream();
    this.port.dispose();
    this.#retire(this.#video);

    for (const subscription of this.#videoSubscriptions.values()) subscription.remove();
    this.#videoSubscriptions.clear();
    this.#video = null;
    this.#listeners.clear();
  }
}
