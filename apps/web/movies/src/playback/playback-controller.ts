import { withReceiverCredential } from "@lar-media/contracts/cast";
import type { ClientDiagnosticsRequest } from "@lar-media/contracts/diagnostics";
import type {
  ClientCapabilities,
  NegotiateResponse,
  SeekResponse,
} from "@lar-media/contracts/media-playback";
import type { StartedPlayback } from "@lar-media/contracts/models/playback";
import { Milliseconds } from "@lar-media/contracts/units";
import type { CallError } from "@lar-media/sdk/effect";
import {
  AutoStart,
  Playback,
  PlayerDiagnostics,
  ProgressReport,
  StallWatchdog,
} from "@lar-media/sdk/effect";
import { Data, Effect, Exit, Option, Predicate, Redacted, Result, Scope, Struct } from "effect";

import type { EpisodeId, MediaFileId, TitleId } from "@/lib/catalog";

import { withoutFailedPath } from "./capabilities";
import {
  bufferedAheadAtSeconds,
  bufferedAheadSeconds,
  frameCounts,
  recoveryObservation,
} from "./diagnostics";
import type { DiagnosedElement } from "./diagnostics";
import { sampleDrift } from "./drift";
import type { DriftElement } from "./drift";
import type { QualityChoice } from "./quality";
import { qualityRequest } from "./quality";
import { ELEMENT_SEEKER, MediaElementPlayer, isBuffered } from "./media-element-player";
import type { MediaElementLike, StreamSeeker } from "./media-element-player";
import {
  PlaybackStep,
  PlaybackStop,
  STOPPED_MESSAGE,
  afterPlaybackFailure,
  afterSessionFailure,
  afterStreamFailure,
  offersResume,
} from "./playback-policy";
import type { AttachedStream, Observe, StreamAttacher, StreamFailure } from "./stream-attachment";
import { describeFailure } from "./stream-attachment";
import { startArgs, startPlay } from "./play-session";
import type { CoreStart, PlayCommands, StartedPlay } from "./play-session";
import {
  matchingLanguageTracks,
  preferredAudioStreamIndex,
  preferredSubtitleTrack,
} from "./preferred-tracks";
import type { TrackPreferences } from "./preferred-tracks";
import { runSdk } from "./sdk-calls";
import { NORMAL_SPEED, clampPlaybackSpeed } from "./speed";
import { SubtitleRetimer, clampSubtitleDelay } from "./subtitle-timing";
import type { RetimedElement } from "./subtitle-timing";
import { SwitchablePlayer } from "./switchable-player";

/** Where playback starts. */
export type StartChoice = Data.TaggedEnum<{
  /** Ask with the resume prompt when there is saved progress, else start at the beginning. */
  Ask: {};
  Resume: {};
  Beginning: {};
  /**
   * Where a group session stands when the stream is ready, read then rather than when asked, so a
   * member who joins a playing session starts at its live position; paused when `play` says so.
   */
  At: { readonly positionMs: () => number; readonly play: () => boolean };
}>;

/** Constructors and matchers for `StartChoice`. */
export const StartChoice = Data.taggedEnum<StartChoice>();

/** Storage callbacks for the short-lived device connection hint used by Auto startup. */
export interface ConnectionHintStorage {
  readonly load: (nowMs: number) => AutoStart.ConnectionHint | null;
  readonly save: (hint: AutoStart.ConnectionHint) => void;
  readonly clear: () => void;
}

export interface PlaybackRequest {
  /** Browser pickers can forward the video and subtitle URLs to a guest's TV. */
  readonly guest?: boolean | undefined;
  /** Short-lived device connection hint callbacks for Auto startup; omitted disables persistence. */
  readonly connectionHint?: ConnectionHintStorage | undefined;
  readonly titleId: TitleId;
  readonly episodeId: EpisodeId | null;
  /** The version to play; null for the one the person last played, else the best quality. */
  readonly fileId: MediaFileId | null;
  readonly start: StartChoice;
  /** The quality this browser plays at, as the viewer last chose it. */
  readonly quality: QualityChoice;
  /** Whether playback follows a group session now, which its progress reports say. */
  readonly session: () => boolean;
  /** Preferred audio and subtitle languages from synced settings; omitted keeps defaults. */
  readonly preferences?: TrackPreferences | undefined;
}

export interface PlaybackServices {
  /** `movies.play.start` and `movies.play.report` of the signed-in person. */
  readonly play: PlayCommands;
  /** The media server's address, where streams are negotiated and media URLs point. */
  readonly mediaBaseUrl: string;
  /** Sends a batch of player diagnostics to the media server as the signed-in person. */
  readonly sendDiagnostics: (request: ClientDiagnosticsRequest) => Promise<void>;
}

/** Sub-stage of `PlaybackPhase.Preparing` shown before the first video frame arrives. */
export type PreparingStage = "starting" | "loading" | "switching";

/** Where playback stands. */
export type PlaybackPhase = Data.TaggedEnum<{
  /** Starting the playback with `movies.play.start`. */
  Starting: {};
  /** Waiting for the viewer to resume or start over. */
  Choosing: { readonly resumeAtMs: number };
  /** Negotiating and loading a stream; `progress` runs from 0 to 1. */
  Preparing: {
    readonly startAtMs: number;
    readonly progress: number;
    readonly stage: PreparingStage;
    readonly slowStartup: boolean;
    readonly canStepDown: boolean;
  };
  /** The stream showed its first frame; buffering and pausing are the element's business. */
  Playing: {};
  /** A path failed and another one is being negotiated. */
  Recovering: { readonly positionMs: number };
  Stopped: { readonly stop: PlaybackStop };
}>;

/** Constructors and matchers for `PlaybackPhase`. */
export const PlaybackPhase = Data.taggedEnum<PlaybackPhase>();

/** Everything the player UI reads. */
export interface PlaybackSnapshot {
  readonly phase: PlaybackPhase;
  /** The latest start as the core answered it: its ids, episode, and file name things to the platform. */
  readonly coreStart: CoreStart | null;
  /** The same start as the media server reads it, with its ticket as the token. */
  readonly started: StartedPlayback | null;
  readonly stream: NegotiateResponse | null;
  /**
   * The stream that plays the start now, which stream info describes: `stream` while the element
   * plays it; while another device does (`handOff`), the stream that device reported
   * (`playsElsewhere`), or null until it reports one.
   */
  readonly playing: NegotiateResponse | null;
  /** The audio track playing, as an ffmpeg stream index. */
  readonly audioStreamIndex: number | null;
  /**
   * The subtitle track shown, or null for none. A picture or styled subtitle shows once a stream that burns
   * it in has loaded; the stream's `burnedInSubtitle` says which one is in the video.
   */
  readonly subtitleId: string | null;
  /**
   * How much later than their file says the text subtitles show, in milliseconds; negative is
   * earlier. It belongs to the text track and file it was set for, and reads 0 while anything else
   * shows: Off or a picture track and back to that track has it again, while choosing another text
   * track, or a version that then plays, drops it.
   */
  readonly subtitleDelayMs: number;
  readonly quality: QualityChoice;
  /**
   * The quality the loaded stream was negotiated with, once one has loaded; it trails `quality`
   * while a change negotiates, and never takes a choice the service refused.
   */
  readonly loadedQuality: QualityChoice | null;
  /** The playback speed multiplier (`0.5–2`); `1` while handed off or in a group session. */
  readonly playbackRate: number;
  /** The browser refused to start playback until the viewer interacts with the page. */
  readonly needsGesture: boolean;
}

/** The parts of the `<video>` element the controller, its player, and its diagnostics read and drive. */
export type PlaybackElement = MediaElementLike &
  RetimedElement &
  DriftElement &
  DiagnosedElement & {
    readonly ownerDocument: {
      readonly defaultView: Pick<Window, "addEventListener" | "removeEventListener"> | null;
    };
  };

// Keep the optional TV request within the same two-second budget as an exit report.
const GUEST_RECEIVER_TIMEOUT_MS = 2_000;

const STALLED_REASON = "Playback stood still while meant to play";

const PLAYBACK_MARKS = {
  start: "movies:playback-start",
  firstFrame: "movies:first-frame",
} as const;

const STOPPED = PlaybackStop.Failed({ message: STOPPED_MESSAGE });

const PLAYHEAD_ADVANCE_MIN_MS = 250;

const PLAYHEAD_GAP_MS = 5 * StallWatchdog.STALL_CHECK_MS;

interface NetworkInformationLike {
  readonly addEventListener: (type: "change", listener: () => void) => void;
  readonly removeEventListener: (type: "change", listener: () => void) => void;
}

const isNetworkInformation = (value: unknown): value is NetworkInformationLike =>
  Predicate.isObject(value) &&
  Predicate.hasProperty(value, "addEventListener") &&
  Predicate.isFunction(value.addEventListener) &&
  Predicate.hasProperty(value, "removeEventListener") &&
  Predicate.isFunction(value.removeEventListener);

const networkConnection = (): NetworkInformationLike | null => {
  const nav: unknown = globalThis.navigator;

  if (!Predicate.isObject(nav) || !Predicate.hasProperty(nav, "connection")) return null;

  return isNetworkInformation(nav.connection) ? nav.connection : null;
};

interface AutoObservation {
  readonly stream: NegotiateResponse;
  saved: boolean;
  continuousMs: number;
  lastPositionMs: number | null;
  lastAtMs: number | null;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const isPlaying = PlaybackPhase.$is("Playing");

const UNHONOURED = [
  "UnsupportedPlayback",
  "TranscodeCapacityReached",
  "InsufficientTranscodeSpace",
] as const;

const isUnhonoured = (failure: { readonly _tag: string }): boolean =>
  UNHONOURED.some((tag) => Predicate.isTagged(failure, tag));

interface StreamChoice {
  readonly quality: QualityChoice;
  readonly burnIn: string | null;
}

interface CarriedLanguages {
  readonly audio: string | null;
  readonly subtitle: string | null;
}

/**
 * Whether a stream plays once it loads, as decided before an await, with how many times playing
 * or pausing had been asked for then (`MediaElementPlayer.intentCount`): a play or pause since
 * overrides it (`#wants`).
 */
interface PlayIntent {
  readonly play: boolean;
  readonly intents: number;
}

interface RenegotiateTarget {
  readonly positionMs?: number;
  readonly play?: PlayIntent;
}

interface ResolvedRenegotiateTarget {
  readonly positionMs: number;
  readonly play: PlayIntent | undefined;
}

interface StartupTarget {
  readonly positionMs: number;
  readonly play: PlayIntent;
  readonly seeks: number;
}

interface VersionSwitch {
  readonly positionMs: number;
  readonly play: PlayIntent;
  readonly from: MediaFileId;
}

interface SubtitleDelay {
  readonly fileId: string;
  readonly trackId: string;
  readonly ms: number;
}

const delayShown = (
  delay: SubtitleDelay | null,
  snapshot: Pick<PlaybackSnapshot, "started" | "subtitleId">,
): number =>
  delay !== null &&
  delay.trackId === snapshot.subtitleId &&
  delay.fileId === snapshot.started?.file.id
    ? delay.ms
    : 0;

const refusesFile = (failure: CallError): boolean =>
  Predicate.isTagged(failure, "Conflict") || Predicate.isTagged(failure, "NotFound");

/**
 * Plays one request in one element. Create it, `start` it, and `dispose` it.
 *
 * Each start takes one ticket from `movies.play.start`, and the controller never renews it (ADR
 * 0011): the media server continues a running stream past the ticket's expiry. When the server
 * answers that the session ended, or refuses an expired ticket for a new stream (after a lost
 * stream, or an audio, quality, or subtitle change long after the start), the controller starts
 * again from where playback is, which takes a new ticket.
 *
 * Another device, such as a Chromecast, can play the start instead (`handOff`): the element lets go
 * of its stream and nothing here negotiates until `takeBack`, while `output` follows that device
 * and `playing` holds the stream it reports (`playsElsewhere`).
 */
export class PlaybackController {
  /** The element as the SDK sees it, which the diagnostics follow. */
  readonly player: MediaElementPlayer;
  /**
   * Whichever player plays the start now: the element, or a device it was handed to (`handOff`).
   * Progress reports and a group session follow it.
   */
  readonly output: SwitchablePlayer;
  readonly #services: PlaybackServices;
  readonly #element: PlaybackElement;
  readonly #request: PlaybackRequest;
  readonly #streams: StreamAttacher;
  #capabilities: ClientCapabilities;
  #fileId: MediaFileId | null;
  #carried: CarriedLanguages | null = null;
  #switching: VersionSwitch | null = null;
  #burnIn: string | null = null;
  #loadedBurnIn: string | null = null;
  #initialSubtitleApplied = false;
  #subtitleSelectionRevision = 0;
  #choicesVersion = 0;
  #negotiation = 0;
  /**
   * The negotiation in flight: its number, and when it began on the stall watchdog's clock; null
   * when none is.
   */
  #negotiating: { readonly ticket: number; readonly sinceMs: number } | null = null;
  /**
   * The attached stream's failure while a negotiation replacing it was in flight
   * (`#onStreamFailure`), until a new stream attaches or that negotiation leaves this one playing.
   */
  #heldFailure: StreamFailure | null = null;
  #loading: { readonly atMs: number; readonly play: PlayIntent } | null = null;
  /**
   * The requested startup position and play intent kept across startup renegotiations until
   * playback renders its first frame, plays, or explicitly seeks past startup.
   */
  #startupTarget: StartupTarget | null = null;
  #snapshot: PlaybackSnapshot = {
    phase: PlaybackPhase.Starting(),
    coreStart: null,
    started: null,
    stream: null,
    playing: null,
    audioStreamIndex: null,
    subtitleId: null,
    subtitleDelayMs: 0,
    quality: "auto",
    loadedQuality: null,
    playbackRate: NORMAL_SPEED,
    needsGesture: false,
  };
  readonly #listeners = new Set<() => void>();
  #current: StartedPlay | null = null;
  #playback: Playback.Playback | null = null;
  #attached: AttachedStream | null = null;
  #nativeReceiver: { readonly started: StartedPlayback; readonly credential: string } | null = null;
  #generation = 0;
  #recoveries = 0;
  #reporting: ProgressReport.StopReporting | null = null;
  #diagnostics: {
    readonly recorder: PlayerDiagnostics.Recorder;
    readonly scope: Scope.Closeable;
    readonly stopDrift: () => void;
  } | null = null;
  #disposed = false;
  /** Where playback was when the page went into the back-forward cache with its stream stopped. */
  #parked: { readonly positionMs: number; readonly play: boolean } | null = null;
  /** Another device plays the start (`handOff`); the element holds no stream meanwhile. */
  #handedOff = false;
  /** The stream the device the start was handed to plays, as it reported it (`playsElsewhere`). */
  #elsewhere: NegotiateResponse | null = null;
  readonly #retimer: SubtitleRetimer;
  #delay: SubtitleDelay | null = null;
  #stallTimer: ReturnType<typeof setInterval> | undefined;
  #stallWatch: StallWatchdog.StallWatch = StallWatchdog.watching(0, performance.now());
  /** The element played since the current stream attached or since it last seeked. */
  #playedSinceMove = false;
  /** Provisional bitrate ceiling applied to local Auto negotiations during this playback. */
  #startupCeiling: AutoStart.StartupCeiling;
  readonly #network: NetworkInformationLike | null;
  #autoObservation: AutoObservation | null = null;

  /**
   * @param streams - Plays each negotiated stream in `element` (`elementAttacher`).
   */
  constructor(
    services: PlaybackServices,
    element: PlaybackElement,
    capabilities: ClientCapabilities,
    streams: StreamAttacher,
    request: PlaybackRequest,
  ) {
    this.#services = services;
    this.#element = element;
    this.#capabilities = capabilities;
    this.#streams = streams;
    this.#request = request;
    this.#fileId = request.fileId;
    const nowMs = Date.now();
    this.#startupCeiling = AutoStart.initialCeiling({
      guest: request.guest === true,
      hint: request.connectionHint?.load(nowMs) ?? null,
      nowMs,
    });
    this.#network = networkConnection();
    this.#network?.addEventListener("change", this.#onNetworkChange);
    this.#snapshot = { ...this.#snapshot, quality: request.quality };
    this.player = new MediaElementPlayer(element);
    this.output = new SwitchablePlayer(this.player);
    this.#retimer = new SubtitleRetimer(element);
    element.addEventListener("playing", this.#onPlaying);
    element.addEventListener("loadeddata", this.#onFirstFrame);
    element.addEventListener("pause", this.#onSettled);
    element.addEventListener("seeking", this.#onSeeking);
    element.ownerDocument.defaultView?.addEventListener("pagehide", this.#onPageHide);
    element.ownerDocument.defaultView?.addEventListener("pageshow", this.#onPageShow);
  }

  readonly #onNetworkChange = (): void => {
    this.#request.connectionHint?.clear();
  };

  #canStepDownStartup(deliveredHeight = this.#snapshot.stream?.video.height): boolean {
    return (
      this.#snapshot.quality === "auto" &&
      AutoStart.stepDownCeiling(this.#startupCeiling, deliveredHeight) !== null
    );
  }

  #preparing(
    startAtMs: number,
    progress: number,
    stage: PreparingStage,
    slowStartup = false,
    deliveredHeight = this.#snapshot.stream?.video.height,
  ): PlaybackPhase {
    return PlaybackPhase.Preparing({
      startAtMs,
      progress,
      stage,
      slowStartup,
      canStepDown: this.#canStepDownStartup(deliveredHeight),
    });
  }

  /**
   * A reload or a navigation away ends the page without unmounting the player, so `dispose` never
   * runs: stop the stream here, at once, or it holds a transcode slot until the media service's
   * idle release. A page going into the back-forward cache (`persisted`) stops it too, as it may
   * stay there indefinitely, and keeps where it was for `#onPageShow`.
   */
  readonly #onPageHide = (event: PageTransitionEvent): void => {
    const playback = this.#playback;

    // A device the start was handed to plays on its own stream, which the page leaves alone.
    if (playback === null || this.#handedOff) return;
    Playback.stopNow(playback);

    if (event.persisted && playback.stream.streamId !== undefined) {
      this.#parked = { positionMs: this.positionMs(), play: this.playing() };
    }
  };

  /**
   * A page back from the back-forward cache holds the stream `#onPageHide` stopped: start again
   * where it was, with a new start of the same version, quality, and tracks. The stopped stream is
   * forgotten first, so neither its failures nor a second stop reach the service.
   */
  readonly #onPageShow = (event: PageTransitionEvent): void => {
    const parked = this.#parked;

    this.#parked = null;

    if (!event.persisted || parked === null || this.#disposed || this.#handedOff) return;

    this.#playback = null;
    this.#recoveries = 0;
    this.#stallWatch = StallWatchdog.watching(parked.positionMs, performance.now());
    this.#update({
      phase: this.#preparing(parked.positionMs, 0.2, "starting"),
    });
    void this.#restart(parked.positionMs, this.#intent(parked.play));
  };

  /** The current state; a new object after every change. */
  readonly getSnapshot = (): PlaybackSnapshot => this.#snapshot;

  /** Calls `listener` after every change; returns the function that stops it. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  };

  #update(change: Partial<PlaybackSnapshot>): void {
    if (this.#disposed) return;

    const next = { ...this.#snapshot, ...change };
    const delayMs = delayShown(this.#delay, next);

    if (delayMs !== this.#snapshot.subtitleDelayMs) this.#retimer.set(delayMs);
    this.#snapshot = {
      ...next,
      subtitleDelayMs: delayMs,
      playing: this.#handedOff ? this.#elsewhere : next.stream,
    };

    for (const listener of this.#listeners) listener();
  }

  #stop(stop: PlaybackStop): void {
    this.#negotiation += 1;
    this.#switching = null;
    this.#startupTarget = null;
    this.#detach();
    this.#update({ phase: PlaybackPhase.Stopped({ stop }) });
  }

  /**
   * Starts the playback, then negotiates or asks where to start. A version the request names that
   * is gone from disk gives way to the one the server picks.
   */
  start(): Promise<void> {
    performance.mark(PLAYBACK_MARKS.start);
    this.#startDiagnostics();
    this.#diagnostics?.recorder.intent();
    this.#streams.preload();
    this.#watchForStalls();

    return this.#begin();
  }

  /**
   * On Auto, starts the stream again where it stood when playback stands still while meant to
   * play, for a stream that fits the connection, and stops with Retry when that does not help.
   * hls.js reports no error while a segment arrives too slowly to play. Time spent waiting for the
   * media service to start answering is the service's, not the link's, so it does not count. Off
   * Auto a new stream would be the same one, so nothing is watched.
   */
  #watchForStalls(): void {
    clearInterval(this.#stallTimer);
    this.#stallWatch = StallWatchdog.watching(this.positionMs(), performance.now());
    this.#stallTimer = setInterval(() => {
      this.#checkStall();
    }, StallWatchdog.STALL_CHECK_MS);
  }

  #checkStall(): void {
    const auto = this.#snapshot.quality === "auto";
    const atMs = performance.now();
    const positionMs = this.player.positionMs();

    const intended =
      auto &&
      this.#attached !== null &&
      !this.#handedOff &&
      this.player.wantsToPlay() &&
      !this.#element.ended &&
      !this.#snapshot.needsGesture &&
      !PlaybackPhase.$is("Stopped")(this.#snapshot.phase);

    const loading = !this.#playedSinceMove || this.player.settling();

    const startupPositionSeconds =
      PlaybackPhase.$is("Preparing")(this.#snapshot.phase) &&
      this.#snapshot.phase.startAtMs > 0 &&
      this.#element.currentTime === 0
        ? this.#snapshot.phase.startAtMs / 1000
        : this.#element.currentTime;

    const [watch, verdict] = StallWatchdog.checked(this.#stallWatch, {
      atMs,
      positionMs,
      intended,
      loading,
      auto,
      service: this.#service(),
      negotiatingSinceMs: this.#negotiating?.sinceMs ?? null,
      startup: {
        bufferedAheadMs: Math.round(
          bufferedAheadAtSeconds(this.#element.buffered, startupPositionSeconds) * 1000,
        ),
        bytesLoaded: this.#attached?.loadedBytes() ?? null,
      },
    });

    this.#stallWatch = watch;

    if (PlaybackPhase.$is("Preparing")(this.#snapshot.phase)) {
      const slowStartup = watch.slowStartup;
      const canStepDown = this.#canStepDownStartup();

      if (
        this.#snapshot.phase.slowStartup !== slowStartup ||
        this.#snapshot.phase.canStepDown !== canStepDown
      ) {
        this.#update({
          phase: PlaybackPhase.Preparing({
            ...this.#snapshot.phase,
            slowStartup,
            canStepDown,
          }),
        });
      }
    }

    this.#observeAutoPlayback(atMs, positionMs, auto && intended && !loading);

    StallWatchdog.StallVerdict.$match(verdict, {
      Wait: () => undefined,
      Recover: () => {
        void this.#follow(
          PlaybackStep.Renegotiate({ afterMs: 0 }),
          this.positionMs(),
          STALLED_REASON,
          { replacing: "stalled" },
        );
      },
      GiveUp: () => {
        this.#stop(STOPPED);
      },
    });
  }

  #saveConnectionHint(stream: NegotiateResponse): void {
    const hint = AutoStart.hintFromSession({
      nowMs: Date.now(),
      observedBps: this.#attached?.observedBitrateBps() ?? null,
      deliveredMode: stream.mode,
      deliveredHeight: stream.video.height,
      ceiling: this.#startupCeiling,
      connectionLimitBps: stream.connection?.limit,
    });

    if (hint !== null) this.#request.connectionHint?.save(hint);
  }

  #observeAutoPlayback(atMs: number, positionMs: number, active: boolean): void {
    const observation = this.#autoObservation;

    if (observation === null || observation.saved) return;

    if (!active) {
      observation.continuousMs = 0;
      observation.lastPositionMs = null;
      observation.lastAtMs = null;

      return;
    }

    if (observation.lastPositionMs === null || observation.lastAtMs === null) {
      observation.lastPositionMs = positionMs;
      observation.lastAtMs = atMs;
      observation.continuousMs = 0;

      return;
    }

    const deltaAtMs = atMs - observation.lastAtMs;
    const deltaPosMs = positionMs - observation.lastPositionMs;

    observation.lastPositionMs = positionMs;
    observation.lastAtMs = atMs;

    if (deltaPosMs >= PLAYHEAD_ADVANCE_MIN_MS && deltaAtMs > 0 && deltaAtMs < PLAYHEAD_GAP_MS) {
      observation.continuousMs += deltaAtMs;

      if (observation.continuousMs >= AutoStart.OBSERVE_PLAYING_MS) {
        observation.saved = true;
        this.#saveConnectionHint(observation.stream);
      }
    } else {
      observation.continuousMs = 0;
    }
  }

  async #begin(): Promise<void> {
    this.#update({ phase: PlaybackPhase.Starting() });

    const ticket = ++this.#negotiation;
    const created = await this.#createPlay();

    if (this.#disposed || ticket !== this.#negotiation) return;

    if (created === null) return this.#stop(STOPPED);

    if (Result.isFailure(created)) {
      if (this.#fileId !== null && refusesFile(created.failure)) {
        this.#fileId = null;

        return this.#begin();
      }

      return this.#follow(afterSessionFailure(created.failure), 0, created.failure.message);
    }

    const play = created.success;

    this.#adopt(play);

    const preferredAudio = preferredAudioStreamIndex(
      this.#request.preferences?.audioLanguage ?? null,
      play.started.file.probe.audio,
    );

    this.#update({
      coreStart: play.start,
      started: play.started,
      audioStreamIndex: preferredAudio,
    });

    return StartChoice.$match(this.#request.start, {
      Beginning: () => this.#negotiate(play, 0, { replacing: "first" }),
      Resume: () => this.#negotiate(play, play.started.resumePositionMs, { replacing: "first" }),
      At: ({ positionMs, play: playing }) =>
        this.#negotiate(play, positionMs(), {
          autoplay: this.#intent(playing()),
          replacing: "first",
        }),
      Ask: () => {
        if (!offersResume(play.started.resumePositionMs)) {
          return this.#negotiate(play, 0, { replacing: "first" });
        }

        this.#update({
          phase: PlaybackPhase.Choosing({ resumeAtMs: play.started.resumePositionMs }),
        });

        return Promise.resolve();
      },
    });
  }

  /** Takes a new ticket with `movies.play.start`; null when the call failed unexpectedly. */
  #createPlay(): Promise<Result.Result<StartedPlay, CallError> | null> {
    return startPlay(
      this.#services.play,
      startArgs(this.#request, this.#fileId, this.#capabilities),
      this.#services.mediaBaseUrl,
    ).catch(() => null);
  }

  /** Makes `play` the current start, reporting its progress from its first stream on. */
  #adopt(play: StartedPlay): void {
    this.#current = play;
    this.#fileId = play.start.file.id;
  }

  /** Answers the resume prompt. */
  choose(from: "resume" | "beginning"): void {
    const play = this.#current;
    const { phase } = this.#snapshot;

    if (play === null || !PlaybackPhase.$is("Choosing")(phase)) return;

    this.#diagnostics?.recorder.intent();
    void this.#negotiate(play, from === "resume" ? phase.resumeAtMs : 0, { replacing: "first" });
  }

  /**
   * Negotiates the first stream of `play` at `positionMs`, or one after the last was dropped.
   * `autoplay` plays it once it loads, by default; `replacing` says why, `other` by default.
   */
  async #negotiate(
    play: StartedPlay,
    positionMs: number,
    options: {
      readonly autoplay?: PlayIntent;
      readonly replacing?: Playback.Replacing;
      readonly stage?: PreparingStage;
    } = {},
  ): Promise<void> {
    const { autoplay = this.#intent(true), replacing = "other", stage = "starting" } = options;

    this.#update({ phase: this.#preparing(positionMs, 0.35, stage) });

    const ticket = ++this.#negotiation;
    const version = this.#choicesVersion;
    const subtitleSelectionRevision = this.#subtitleSelectionRevision;
    const seeks = this.player.seekCount();
    const chosen = this.#chosen();

    this.#startupTarget = { positionMs, play: autoplay, seeks };

    const negotiating = { ticket, sinceMs: performance.now() };

    this.#negotiating = negotiating;

    const negotiated = await runSdk(
      Playback.negotiate(
        play.started,
        this.#capabilities,
        Milliseconds.make(Math.max(0, positionMs)),
        Option.fromNullishOr(this.#snapshot.audioStreamIndex),
        this.#localStreamChoices(replacing),
      ),
    );

    if (this.#negotiating === negotiating) this.#negotiating = null;

    // A hand-off or newer negotiation makes this answer stale; stop any stream it opened.
    if (this.#disposed || this.#handedOff || ticket !== this.#negotiation) {
      if (negotiated !== null && Result.isSuccess(negotiated)) {
        Playback.stopNow({ started: play.started, stream: negotiated.success });
      }

      return;
    }

    if (negotiated === null) return this.#stop(STOPPED);

    if (Result.isFailure(negotiated)) {
      if (isUnhonoured(negotiated.failure) && this.#dropChoices()) {
        return this.#negotiate(play, positionMs, { ...options, autoplay });
      }

      const switching = this.#switching;

      if (switching !== null) {
        this.#switching = null;
        this.#fileId = switching.from;

        return this.#restart(switching.positionMs, switching.play);
      }

      return this.#follow(
        afterPlaybackFailure(negotiated.failure),
        positionMs,
        negotiated.failure.message,
        { resume: autoplay, replacing },
      );
    }

    const playback: Playback.Playback = { started: play.started, stream: negotiated.success };

    this.#diagnostics?.recorder.reached("negotiated");
    this.#pickCarriedSubtitle(negotiated.success);

    const initialSubtitle =
      subtitleSelectionRevision === this.#subtitleSelectionRevision
        ? this.#pickInitialSubtitle(negotiated.success)
        : null;

    this.#update({
      phase: this.#preparing(positionMs, 0.7, "loading", false, negotiated.success.video.height),
    });
    this.#startReporting(play);
    await this.#load(playback, autoplay, chosen);

    const initialPositionMs = seeks === this.player.seekCount() ? positionMs : this.positionMs();

    const initialTarget: RenegotiateTarget = {
      positionMs: initialPositionMs,
      play: autoplay,
    };

    if (
      initialSubtitle !== null &&
      subtitleSelectionRevision === this.#subtitleSelectionRevision &&
      this.#stillPlaying(ticket, playback) &&
      this.#snapshot.subtitleId === null
    ) {
      if (!isPlaying(this.#snapshot.phase)) {
        this.#startupTarget = {
          positionMs: initialPositionMs,
          play: autoplay,
          seeks: this.player.seekCount(),
        };
      }

      this.#applySubtitle(initialSubtitle, initialTarget);

      return;
    }

    if (
      version !== this.#choicesVersion &&
      this.#stillPlaying(ticket, playback) &&
      !isPlaying(this.#snapshot.phase)
    ) {
      this.#startupTarget = {
        positionMs: initialPositionMs,
        play: autoplay,
        seeks: this.player.seekCount(),
      };
    }

    this.#catchUpOnChoices(version, ticket, initialTarget);
  }

  #activeStartupTarget(): StartupTarget | null {
    const target = this.#startupTarget;

    if (target === null) return null;

    if (isPlaying(this.#snapshot.phase) || target.seeks !== this.player.seekCount()) {
      this.#startupTarget = null;

      return null;
    }

    return target;
  }

  #renegotiateTarget(target: RenegotiateTarget = {}): ResolvedRenegotiateTarget {
    const startup = this.#activeStartupTarget();

    return {
      positionMs: target.positionMs ?? startup?.positionMs ?? this.positionMs(),
      play: target.play ?? startup?.play,
    };
  }

  #catchUpOnChoices(version: number, ticket: number, target: RenegotiateTarget = {}): void {
    const playback = this.#playback;

    if (
      this.#disposed ||
      playback === null ||
      ticket !== this.#negotiation ||
      version === this.#choicesVersion
    ) {
      return;
    }

    const resolved = this.#renegotiateTarget(target);

    void this.#renegotiate(
      playback,
      resolved.positionMs,
      this.#snapshot.audioStreamIndex,
      resolved.play !== undefined ? { play: resolved.play } : {},
    );
  }

  /** The playback position, or where the stream being attached starts. */
  positionMs(): number {
    return this.#loading?.atMs ?? this.player.positionMs();
  }

  /** Whether playback is under way, or the stream being attached will play. */
  playing(): boolean {
    return this.#loading === null ? !this.#element.paused : this.#wants(this.#loading.play);
  }

  /** `play`, as decided now. */
  #intent(play: boolean): PlayIntent {
    return { play, intents: this.player.intentCount() };
  }

  /**
   * Whether to play now: as `intent` decided, unless playing or pausing was asked for since, so an
   * answer that arrives late applies to what the viewer wants when it arrives.
   */
  #wants(intent: PlayIntent): boolean {
    return intent.intents === this.player.intentCount() ? intent.play : this.player.wantsToPlay();
  }

  /** Native playback can send the element's source and its text tracks to another screen. */
  #elementStream(stream: NegotiateResponse): NegotiateResponse {
    if (this.#nativeReceiver === null) return stream;
    const { credential } = this.#nativeReceiver;

    return Struct.assign(stream, {
      url: withReceiverCredential(stream.url, credential),
      subtitles: stream.subtitles.map((track) =>
        track.url === undefined
          ? track
          : { ...track, url: withReceiverCredential(track.url, credential) },
      ),
    });
  }

  /** Attaches `playback`'s stream, and plays it once attached when `play` still wants it. */
  async #load(playback: Playback.Playback, play: PlayIntent, chosen: StreamChoice): Promise<void> {
    this.#detach();

    const generation = ++this.#generation;

    this.#playback = playback;
    this.#loading = { atMs: playback.stream.startSeconds * 1000, play };

    if (
      this.#request.guest === true &&
      (this.#nativeReceiver?.started !== playback.started || this.#recoveries > 0)
    ) {
      const lent = await runSdk(
        Playback.lendToReceiver(playback.started).pipe(Effect.timeout(GUEST_RECEIVER_TIMEOUT_MS)),
      );

      if (this.#disposed || generation !== this.#generation) return;
      this.#nativeReceiver =
        lent !== null && Result.isSuccess(lent)
          ? { started: playback.started, credential: Redacted.value(lent.success) }
          : null;
    }

    const stream = this.#elementStream(playback.stream);
    this.#playedSinceMove = false;
    this.#switching = null;
    this.#update({
      stream,
      started: playback.started,
      audioStreamIndex: stream.audio?.streamIndex ?? null,
    });

    const attached = await this.#streams.attach(
      stream,
      stream.startSeconds,
      (failure) => {
        if (generation === this.#generation) this.#onStreamFailure(failure);
      },
      {
        observe: (observation) => {
          if (generation === this.#generation) this.#observe(observation);
        },
        reached: (stage) => {
          if (generation === this.#generation) this.#diagnostics?.recorder.reached(stage);
        },
      },
    );

    if (this.#disposed || generation !== this.#generation) {
      attached.detach();

      return;
    }

    this.#attached = attached;
    this.#autoObservation = {
      stream: playback.stream,
      saved: false,
      continuousMs: 0,
      lastPositionMs: null,
      lastAtMs: null,
    };

    if (chosen.quality === "auto" && playback.stream.connection?.limit !== undefined) {
      this.#autoObservation.saved = true;
      this.#saveConnectionHint(playback.stream);
    }

    this.#observe(
      PlayerDiagnostics.attached(playback, attached.engine === "hls.js" ? "hls.js" : "html-video"),
    );
    this.#loadedBurnIn = chosen.burnIn;
    this.#update({ loadedQuality: chosen.quality });
    this.player.setSeeker(stream.mode === "direct" ? ELEMENT_SEEKER : this.#hlsSeeker());
    this.#applyPlaybackRate();

    if (this.#wants(play)) await this.#play();

    if (generation === this.#generation) this.#loading = null;
  }

  async #play(): Promise<void> {
    try {
      await this.player.play();
      this.#update({ needsGesture: false });
    } catch {
      this.#update({ needsGesture: true });
    }
  }

  /** Plays after the browser asked for a gesture; call it from a click or key handler. */
  resumeWithGesture(): void {
    void this.#play();
  }

  #detach(): void {
    this.#loading = null;
    this.#heldFailure = null;
    this.#autoObservation = null;
    this.#attached?.detach();
    this.#attached = null;
    this.player.setSeeker(ELEMENT_SEEKER);
  }

  #hlsSeeker(): StreamSeeker {
    return {
      reaches: (positionMs) => isBuffered(this.#element.buffered, positionMs / 1000),
      move: async (positionMs, signal) => {
        const playback = this.#playback;

        if (playback === null) return;

        const moved = await runSdk(Playback.seekStream(playback, Milliseconds.make(positionMs)));

        if (signal.aborted || this.#disposed || playback !== this.#playback) return;

        if (moved === null) {
          return this.#follow(
            PlaybackStep.Renegotiate({ afterMs: 0 }),
            positionMs,
            "The seek could not reach the media service",
          );
        }

        if (Result.isFailure(moved)) {
          return this.#follow(
            afterPlaybackFailure(moved.failure),
            positionMs,
            moved.failure.message,
          );
        }

        await this.#moveTo(playback, moved.success, positionMs);
      },
    };
  }

  async #moveTo(
    playback: Playback.Playback,
    moved: Option.Option<SeekResponse>,
    positionMs: number,
  ): Promise<void> {
    const seconds = positionMs / 1000;

    if (Option.isNone(moved) || moved.value.generation === playback.stream.generation) {
      this.#element.currentTime = seconds;

      return;
    }

    const next = Playback.inGeneration(playback, moved.value);

    const attached = this.#attached;

    this.#playback = next;
    // A failure held from the playlist this one replaces says nothing of what plays now.
    this.#heldFailure = null;
    const stream = this.#elementStream(next.stream);
    this.#update({ stream });

    if (attached === null) return;
    await attached.reloadPlaylist(stream.url, seconds);

    if (this.#disposed || this.#playback !== next) return;
    this.#applyPlaybackRate();

    if (!this.player.wantsToPlay()) return;
    await this.#play();
  }

  /**
   * Hands the start to another device, such as a Chromecast: the media server keeps one stream per
   * start, so the element lets go of its stream and nothing here negotiates (no recovery, and
   * audio, subtitle, and quality choices only noted) until `takeBack`. The caller switches `output`
   * to the other device first, so the element emptying itself is not reported.
   */
  handOff(): void {
    if (this.#handedOff || this.#disposed) return;
    this.#handedOff = true;
    this.#nativeReceiver = null;
    this.#elsewhere = null;
    this.#negotiation += 1;
    this.#switching = null;
    this.#startupTarget = null;
    // Late callbacks of the released stream belong to an old generation and do nothing.
    this.#generation += 1;
    this.#detach();

    if (this.#element.playbackRate !== NORMAL_SPEED) this.player.setPlaybackRate(NORMAL_SPEED);

    this.#update({ playbackRate: NORMAL_SPEED });
  }

  /**
   * Records `stream` as what the device the start was handed to plays (`handOff`), for stream
   * info, until that device reports another or the start comes back (`takeBack`).
   */
  playsElsewhere(stream: NegotiateResponse): void {
    if (!this.#handedOff || this.#disposed) return;
    this.#elsewhere = stream;
    this.#update({});
  }

  /** Whether another device plays the start now (`handOff`). */
  isHandedOff(): boolean {
    return this.#handedOff;
  }

  /** Whether the start is still handed off, and `ticket` the newest negotiation, after an await. */
  #stillHandedOff(ticket: number): boolean {
    return !this.#disposed && this.#handedOff && ticket === this.#negotiation;
  }

  /** Whether `playback` is still the active local stream for `ticket` after an await. */
  #stillPlaying(ticket: number, playback: Playback.Playback): boolean {
    return (
      !this.#disposed &&
      !this.#handedOff &&
      ticket === this.#negotiation &&
      this.#playback === playback
    );
  }

  /**
   * Takes a new start of the same file while another device plays it (`handOff`), for that device to
   * negotiate with: its stream needs a new ticket once the old one expired or its session ended
   * (ADR 0011). The old start's reports end where `output` stands, and the new start's follow
   * `output`. Answers the new start as the media server reads it, or null when it could not start
   * or the start came back meanwhile.
   */
  async startHandedOff(): Promise<StartedPlayback | null> {
    if (!this.#handedOff || this.#disposed) return null;

    const ticket = ++this.#negotiation;

    await this.#closeReporting();

    const created = this.#stillHandedOff(ticket) ? await this.#createPlay() : null;

    if (created === null || Result.isFailure(created) || !this.#stillHandedOff(ticket)) {
      return null;
    }

    const play = created.success;

    this.#adopt(play);
    this.#playback = null;
    this.#update({ coreStart: play.start, started: play.started });
    this.#startReporting(play);

    return play.started;
  }

  /**
   * Takes the start back at `positionMs` after `handOff`: negotiates a new stream for this element
   * there, with the current start's ticket, and plays it when `play` is set. A ticket the server
   * refuses as expired leads to a new start, as for any negotiation.
   */
  takeBack(positionMs: number, play: boolean, load: "pending" | "settled" = "settled"): void {
    if (!this.#handedOff || this.#disposed) return;
    this.#handedOff = false;
    this.#elsewhere = null;
    this.#startupTarget = null;
    this.#recoveries = 0;

    const current = this.#current;
    const playback = this.#playback;

    if (current === null) {
      this.#update({});

      return;
    }

    this.#update({ phase: this.#preparing(positionMs, 0.5, "starting") });

    this.#stallWatch = StallWatchdog.watching(positionMs, performance.now());

    // An unanswered receiver negotiation can still replace a stream or credential of its start.
    if (load === "pending") {
      void this.#restart(positionMs, this.#intent(play));

      return;
    }

    if (playback === null) {
      void this.#negotiate(current, positionMs, { autoplay: this.#intent(play) });

      return;
    }

    void this.#renegotiate(playback, positionMs, this.#snapshot.audioStreamIndex, {
      play: this.#intent(play),
    });
  }

  /**
   * What the player can tell of the media service's part in a stand-still. hls.js sees when each
   * answer begins; the element, Safari's own HLS player, sees no requests, so an encode there
   * waits as long as off Auto, as on iOS.
   */
  #service(): StallWatchdog.ServiceState {
    const attached = this.#attached;

    if (attached?.engine === "hls.js") return attached.waitingOnService() ? "waiting" : "answering";

    return this.#playback?.stream.mode.startsWith("transcode-") === true ? "unknown" : "answering";
  }

  /**
   * Follows a failure of the playing stream. While a negotiation that replaces it is in flight the
   * failure is held: the media service ends a stream it replaces, so its pending requests fail
   * then, and the new stream is on its way. A new stream drops it, and so does a seek once it has
   * loaded another generation's playlist; a negotiation that leaves the stream as it was follows
   * it (`#followHeldFailure`), as it would have been followed at once with no negotiation in
   * flight, a seek still on its way included.
   */
  #onStreamFailure(failure: StreamFailure): void {
    if (this.#negotiating !== null) {
      this.#heldFailure ??= failure;

      return;
    }

    void this.#follow(afterStreamFailure(failure), this.positionMs(), describeFailure(failure));
  }

  /** Follows the failure held while a negotiation was in flight, which was the stream's own. */
  #followHeldFailure(): void {
    const held = this.#heldFailure;

    this.#heldFailure = null;

    if (held !== null) this.#onStreamFailure(held);
  }

  readonly #observe: Observe = (observation) => {
    this.#diagnostics?.recorder.record(observation);
  };

  /**
   * Takes the recovery `step` from `positionMs`. `resume` says whether playback goes on afterwards
   * when it starts again with a new ticket or a first stream; by default it plays. A renegotiation
   * reports `replacing` as why the stream is replaced, `other` by default.
   */
  async #follow(
    step: PlaybackStep,
    positionMs: number,
    reason: string,
    options: { readonly resume?: PlayIntent; readonly replacing?: Playback.Replacing } = {},
  ): Promise<void> {
    const { resume = this.#intent(true), replacing = "other" } = options;

    if (this.#disposed || this.#handedOff) return;

    const recovery = recoveryObservation(step, reason);

    if (Option.isSome(recovery)) this.#observe(recovery.value);

    if (PlaybackStep.$is("Stop")(step)) return this.#stop(step.stop);

    this.#recoveries += 1;

    if (this.#recoveries > Playback.MAX_RECOVERIES) return this.#stop(STOPPED);

    const playback = this.#playback;
    const play = this.#current;

    if (play === null || PlaybackStep.$is("NewSession")(step)) {
      return this.#restart(positionMs, resume);
    }

    if (playback === null) {
      if (PlaybackStep.$is("Renegotiate")(step)) await sleep(step.afterMs);

      return this.#negotiate(play, positionMs, { autoplay: resume, replacing });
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
        this.#detach();
        // The player reports where the next stream starts, and a seek meanwhile moves it there.
        this.player.setSeeker(this.#waitingSeeker());
        this.player.seek(positionMs);
        this.#update({ phase: PlaybackPhase.Recovering({ positionMs }) });

        return this.#renegotiate(playback, positionMs, this.#snapshot.audioStreamIndex);
      },
      Renegotiate: async ({ afterMs }) => {
        await sleep(afterMs);

        return this.#renegotiate(playback, positionMs, this.#snapshot.audioStreamIndex, {
          replacing,
        });
      },
    });
  }

  /**
   * Seeks while no stream is attached, as while another way to play is negotiated: a seek moves
   * the position the player reports, and shows, which the next negotiation asks for, and waits for
   * that stream, whose attaching ends it.
   */
  #waitingSeeker(): StreamSeeker {
    return {
      reaches: () => false,
      move: (positionMs, signal) => {
        if (PlaybackPhase.$is("Recovering")(this.#snapshot.phase)) {
          this.#update({ phase: PlaybackPhase.Recovering({ positionMs }) });
        }

        return new Promise((resolve) => {
          signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
    };
  }

  async #reloadPlaylist(playback: Playback.Playback, positionMs: number): Promise<void> {
    const moved = await runSdk(Playback.seekStream(playback, Milliseconds.make(positionMs)));

    if (this.#disposed || playback !== this.#playback) return;

    if (moved !== null && Result.isSuccess(moved)) {
      return this.#moveTo(playback, moved.success, positionMs);
    }

    return this.#renegotiate(playback, positionMs, this.#snapshot.audioStreamIndex);
  }

  /**
   * Starts again at `positionMs` with a new `movies.play.start`, and so a new ticket: after the
   * session ended, after the server refused the old ticket as expired, or to play another version.
   * The old start's stream stops and its reports end at where it stopped. `play` says whether the
   * new stream plays, by default yes.
   */
  async #restart(positionMs: number, play: PlayIntent = this.#intent(true)): Promise<void> {
    const ticket = ++this.#negotiation;
    const previous = this.#playback;
    // The last report reads the element's position, which detaching resets to 0.
    const reported = this.#closeReporting();

    this.#startupTarget = null;
    this.#detach();
    this.#playback = null;

    if (previous !== null) void runSdk(Playback.stop(previous));
    await reported;

    const created = this.#disposed ? null : await this.#createPlay();

    if (this.#disposed || ticket !== this.#negotiation) return;

    const switching = this.#switching;

    if (switching !== null && (created === null || Result.isFailure(created))) {
      this.#switching = null;
      this.#fileId = switching.from;

      return this.#restart(switching.positionMs, switching.play);
    }

    if (created === null || Result.isFailure(created)) this.#carried = null;

    if (created === null) return this.#stop(STOPPED);

    if (Result.isFailure(created)) {
      return this.#follow(
        afterSessionFailure(created.failure),
        positionMs,
        created.failure.message,
        { resume: play },
      );
    }

    const next = created.success;
    const durationMs = next.started.file.probe.durationMs;

    this.#adopt(next);
    this.#update(
      this.#carried === null
        ? { coreStart: next.start, started: next.started }
        : {
            coreStart: next.start,
            started: next.started,
            audioStreamIndex: this.#carriedAudio(next.started),
          },
    );

    return this.#negotiate(next, durationMs > 0 ? Math.min(positionMs, durationMs) : positionMs, {
      autoplay: play,
    });
  }

  #carriedAudio(started: StartedPlayback): number | null {
    const language = this.#carried?.audio ?? null;

    if (language === null) return null;

    return preferredAudioStreamIndex(language, started.file.probe.audio);
  }

  #pickCarriedSubtitle(stream: NegotiateResponse): void {
    const carried = this.#carried;

    if (carried === null) return;
    this.#carried = null;

    const subtitleLanguage = carried.subtitle;

    const textTracks = stream.subtitles.filter(
      (candidate) => !Playback.needsSubtitleBurnIn(candidate) && candidate.url !== undefined,
    );

    const track =
      subtitleLanguage === null
        ? undefined
        : matchingLanguageTracks(textTracks, subtitleLanguage)[0];

    if (this.#delay !== null && this.#delay.fileId !== this.#fileId) this.#delay = null;
    this.#update({ subtitleId: track?.id ?? null });
  }

  #pickInitialSubtitle(stream: NegotiateResponse): string | null {
    if (this.#initialSubtitleApplied) return null;
    this.#initialSubtitleApplied = true;

    const preferred = preferredSubtitleTrack(
      this.#request.preferences?.subtitleLanguage ?? null,
      stream.subtitles,
    );

    const track = stream.subtitles.find((candidate) => candidate.id === preferred?.id);

    if (track === undefined) return null;

    if (Playback.needsSubtitleBurnIn(track)) return track.id;

    this.#update({ subtitleId: track.id });

    return null;
  }

  /**
   * Plays version `fileId` from where playback is, in a new start: the media server streams one
   * file per start. Track choices name the old file's streams, so the audio and text subtitle
   * languages carry over instead, and a burned-in subtitle is dropped. Another pick before the new
   * stream loads starts from the same place with the same languages; a version that cannot start
   * gives way to the one that played. At the resume prompt the new version's start asks again.
   *
   * @returns Whether a switch started; false before a start exists, while another device plays
   *   it, or for the version already chosen.
   */
  selectVersion(fileId: MediaFileId): boolean {
    const { started, stream, audioStreamIndex, subtitleId, phase } = this.#snapshot;
    const current = this.#current;

    if (
      started === null ||
      current === null ||
      this.#disposed ||
      this.#handedOff ||
      fileId === this.#fileId
    ) {
      return false;
    }

    if (PlaybackPhase.$is("Choosing")(phase) || PlaybackPhase.$is("Starting")(phase)) {
      this.#fileId = fileId;
      this.#update({ audioStreamIndex: null });
      void this.start();

      return true;
    }

    const pending = this.#switching;

    const firstStream =
      PlaybackPhase.$is("Preparing")(phase) && this.#attached === null && this.#loading === null
        ? phase.startAtMs
        : null;

    const positionMs = pending?.positionMs ?? firstStream ?? this.positionMs();
    const play = pending?.play ?? this.#intent(firstStream === null ? this.playing() : true);

    this.#carried ??= {
      audio:
        started.file.probe.audio.find((track) => track.index === audioStreamIndex)?.language ??
        null,
      subtitle:
        stream?.subtitles.find(
          (track) => track.id === subtitleId && !Playback.needsSubtitleBurnIn(track),
        )?.language ?? null,
    };
    this.#switching = { positionMs, play, from: pending?.from ?? current.start.file.id };
    this.#startupTarget = null;
    this.#fileId = fileId;
    this.#burnIn = null;
    this.#loadedBurnIn = null;
    this.#initialSubtitleApplied = true;
    this.#choicesVersion += 1;
    this.#recoveries = 0;
    this.#update({
      audioStreamIndex: null,
      subtitleId: null,
      phase: this.#preparing(positionMs, 0.2, "switching"),
    });
    this.#diagnostics?.recorder.intent();
    void this.#restart(positionMs, play);

    return true;
  }

  /**
   * Negotiates a new stream of the current start at `positionMs` with the same ticket. A ticket
   * the server refuses as expired leads to a new start (`afterPlaybackFailure`). After a stall, the
   * answer tells the stall watchdog whether the stream changed.
   */
  async #renegotiate(
    playback: Playback.Playback,
    positionMs: number,
    audioStreamIndex: number | null,
    options: {
      /** Play the new stream, or not; by default as the old one was. */
      readonly play?: PlayIntent | undefined;
      /**
       * For a negotiation the viewer asked for (another quality or picture subtitle): undoes the
       * choice when the service cannot honour it, and the current stream plays on.
       */
      readonly revert?: () => void;
      /** Why the stream is replaced, which a request on Auto reports; `other` by default. */
      readonly replacing?: Playback.Replacing;
      /** Preparing sub-stage to show if this renegotiation runs before the first frame. */
      readonly stage?: PreparingStage | undefined;
    } = {},
  ): Promise<void> {
    // The device the start was handed to negotiates its own stream (`casting/`).
    if (this.#handedOff) return;
    const { replacing = "other", stage } = options;
    const wasPlaying = this.#intent(this.playing());
    const ticket = ++this.#negotiation;
    const version = this.#choicesVersion;
    const seeks = this.player.seekCount();
    const chosen = this.#chosen();

    if (stage !== undefined && PlaybackPhase.$is("Preparing")(this.#snapshot.phase)) {
      this.#update({
        phase: this.#preparing(this.#snapshot.phase.startAtMs, 0.35, stage, false),
      });
    }

    const negotiating = { ticket, sinceMs: performance.now() };

    this.#negotiating = negotiating;

    const negotiated = await runSdk(
      Playback.negotiate(
        playback.started,
        this.#capabilities,
        Milliseconds.make(Math.max(0, positionMs)),
        Option.fromNullishOr(audioStreamIndex),
        this.#localStreamChoices(replacing),
      ),
    );

    if (this.#negotiating === negotiating) this.#negotiating = null;

    const answered =
      negotiated !== null && Result.isSuccess(negotiated)
        ? { started: playback.started, stream: negotiated.success }
        : null;

    // An answer applies only to the start and the position the person is at when it arrives: a
    // later start (another title or version), negotiation, or hand-off drops it, and a seek since
    // the asking asks again from where the seek went.
    if (this.#disposed) {
      if (answered !== null) Playback.stopNow(answered);

      return;
    }

    if (
      this.isHandedOff() ||
      ticket !== this.#negotiation ||
      this.#playback?.started !== playback.started
    ) {
      return;
    }

    // A seek since the asking asks again from where it went, and replaces the stream for the seek.
    if (seeks !== this.player.seekCount()) {
      if (answered !== null) Playback.stopNow(answered);

      return this.#renegotiate(playback, this.positionMs(), audioStreamIndex, {
        ...options,
        replacing: "other",
      });
    }

    if (negotiated === null) return this.#stop(STOPPED);

    if (Result.isFailure(negotiated) && isUnhonoured(negotiated.failure)) {
      if (options.revert !== undefined) {
        options.revert();

        if (PlaybackPhase.$is("Preparing")(this.#snapshot.phase)) {
          this.#update({
            phase: this.#preparing(this.#snapshot.phase.startAtMs, 0.7, "loading", false),
          });
        }

        // The service kept the stream, so a failure it had meanwhile was its own.
        this.#followHeldFailure();

        return;
      }

      if (this.#dropChoices()) {
        return this.#renegotiate(playback, positionMs, audioStreamIndex, {
          play: options.play ?? wasPlaying,
          replacing,
          stage,
        });
      }
    }

    const resume = options.play ?? {
      ...wasPlaying,
      play: wasPlaying.play || !isPlaying(this.#snapshot.phase),
    };

    if (Result.isFailure(negotiated)) {
      return this.#follow(
        afterPlaybackFailure(negotiated.failure),
        positionMs,
        negotiated.failure.message,
        { resume, replacing },
      );
    }

    if (replacing === "stalled") {
      this.#stallWatch = StallWatchdog.answered(
        this.#stallWatch,
        this.#playback.stream,
        negotiated.success,
      );
    }

    if (PlaybackPhase.$is("Preparing")(this.#snapshot.phase)) {
      this.#update({
        phase: this.#preparing(
          this.#snapshot.phase.startAtMs,
          0.7,
          "loading",
          false,
          negotiated.success.video.height,
        ),
      });
    }

    await this.#load({ started: playback.started, stream: negotiated.success }, resume, chosen);

    this.#catchUpOnChoices(version, ticket);
  }

  /** Switches to another audio track by renegotiating with it. */
  selectAudio(streamIndex: number): void {
    const playback = this.#playback;

    if (playback === null || streamIndex === this.#snapshot.audioStreamIndex) return;

    const resolved = this.#renegotiateTarget();

    this.#update({ audioStreamIndex: streamIndex });
    void this.#renegotiate(
      playback,
      resolved.positionMs,
      streamIndex,
      resolved.play !== undefined ? { play: resolved.play } : {},
    );
  }

  /**
   * The quality cap, burned-in subtitle, and on Auto the report of the stream replaced, for a
   * negotiation that replaces a stream for `replacing`, `other` by default, as a Cast receiver's
   * does. Leaves out this browser's provisional Auto startup ceiling so another device negotiates
   * on its own connection.
   */
  streamChoices(replacing: Playback.Replacing = "other"): Playback.StreamChoices {
    return {
      ...qualityRequest(this.#snapshot.quality, replacing),
      burnInSubtitle: Option.fromNullishOr(this.#burnIn),
    };
  }

  #localStreamChoices(replacing: Playback.Replacing = "other"): Playback.StreamChoices {
    return {
      ...qualityRequest(this.#snapshot.quality, replacing, this.#startupCeiling),
      burnInSubtitle: Option.fromNullishOr(this.#burnIn),
    };
  }

  /**
   * Steps a slow Auto startup down to the lower startup bitrate ceiling (`STEP_DOWN_STARTUP_BITRATE`)
   * without leaving Auto or reporting a stall. Preserves position, tracks, and play intent.
   */
  stepDownStartupQuality(): void {
    if (this.#disposed || this.#handedOff || this.#snapshot.quality !== "auto") return;

    const next = AutoStart.stepDownCeiling(
      this.#startupCeiling,
      this.#snapshot.stream?.video.height,
    );

    if (next === null) return;

    this.#startupCeiling = next;
    this.#choicesVersion += 1;

    const { phase } = this.#snapshot;

    if (PlaybackPhase.$is("Preparing")(phase)) {
      this.#update({
        phase: this.#preparing(phase.startAtMs, 0.35, "switching", false),
      });
    }

    const playback = this.#playback;

    if (playback === null) {
      const play = this.#current;

      if (play !== null) {
        const resolved = this.#renegotiateTarget();

        void this.#negotiate(play, resolved.positionMs, {
          autoplay: resolved.play ?? this.#intent(true),
          replacing: "other",
          stage: "switching",
        });
      }

      return;
    }

    const resolved = this.#renegotiateTarget();

    void this.#renegotiate(playback, resolved.positionMs, this.#snapshot.audioStreamIndex, {
      play: resolved.play,
      replacing: "other",
      stage: "switching",
    });
  }

  #chosen(): StreamChoice {
    return { quality: this.#snapshot.quality, burnIn: this.#burnIn };
  }

  #burnInTrack(id: string | null): string | null {
    const track = this.#snapshot.stream?.subtitles.find((candidate) => candidate.id === id);

    return track !== undefined && Playback.needsSubtitleBurnIn(track) ? track.id : null;
  }

  #dropChoices(): boolean {
    if (
      this.#snapshot.quality === "auto" &&
      AutoStart.StartupCeiling.$is("Capped")(this.#startupCeiling)
    ) {
      this.#startupCeiling = AutoStart.StartupCeiling.Uncapped();
      this.#choicesVersion += 1;

      if (PlaybackPhase.$is("Preparing")(this.#snapshot.phase)) {
        this.#update({
          phase: this.#preparing(
            this.#snapshot.phase.startAtMs,
            this.#snapshot.phase.progress,
            this.#snapshot.phase.stage,
            this.#snapshot.phase.slowStartup,
          ),
        });
      }

      return true;
    }

    if (this.#snapshot.quality === "auto" && this.#burnIn === null) return false;

    const shown = this.#snapshot.subtitleId;

    this.#startupCeiling = AutoStart.StartupCeiling.Uncapped();
    this.#burnIn = null;
    this.#choicesVersion += 1;
    this.#update({ quality: "auto", subtitleId: this.#burnInTrack(shown) === null ? shown : null });

    return true;
  }

  /** Ignore a late response after switching editions. */
  updateSubtitle(change: Playback.SubtitleChange): void {
    const { started, stream } = this.#snapshot;

    if (started === null || stream === null || String(started.file.id) !== change.fileId) return;
    this.#update({
      stream: this.#elementStream(Playback.updatedSubtitles(started, stream, change)),
    });

    if ("track" in change) this.selectSubtitle(change.track.id);
    else if (this.#snapshot.subtitleId === change.remove) this.selectSubtitle(null);
  }

  /**
   * Shows the subtitle track `id`, or none. Entering or leaving a picture or styled subtitle
   * renegotiates at the current position. Plain text tracks switch in place.
   */
  selectSubtitle(id: string | null): void {
    this.#subtitleSelectionRevision += 1;
    this.#applySubtitle(id);
  }

  #applySubtitle(id: string | null, target: RenegotiateTarget = {}): void {
    const burnIn = this.#burnInTrack(id);
    const previous = this.#snapshot.subtitleId;

    this.#initialSubtitleApplied = true;

    if (id !== null && burnIn === null && id !== this.#delay?.trackId) this.#delay = null;

    if (burnIn === this.#burnIn) return this.#update({ subtitleId: id });

    this.#changeChoices(
      () => {
        // Cast reads the stream choices synchronously when the subtitle changes.
        this.#burnIn = burnIn;
        this.#update({ subtitleId: id });
      },
      previous,
      target,
    );
  }

  /**
   * Shows the text subtitles `delayMs` later than their file says (earlier when negative), held
   * to `SUBTITLE_DELAY`'s range, until another track or version is chosen. Only the cues in this
   * element move: nothing reaches the media service.
   *
   * @returns Whether the delay was set; false without a start or a text subtitle chosen.
   */
  setSubtitleDelay(delayMs: number): boolean {
    const { started, subtitleId } = this.#snapshot;

    if (started === null || subtitleId === null || this.#burnInTrack(subtitleId) !== null) {
      return false;
    }

    this.#delay = { fileId: started.file.id, trackId: subtitleId, ms: clampSubtitleDelay(delayMs) };
    this.#update({});

    return true;
  }

  /** Plays at `quality` from here on, renegotiating when it changes. */
  selectQuality(quality: QualityChoice): void {
    if (quality === this.#snapshot.quality) return;

    this.#changeChoices(
      () => {
        const { phase } = this.#snapshot;

        if (PlaybackPhase.$is("Preparing")(phase)) {
          this.#update({
            quality,
            phase: PlaybackPhase.Preparing({
              ...phase,
              stage: "switching",
              slowStartup: false,
              canStepDown:
                quality === "auto" &&
                AutoStart.stepDownCeiling(
                  this.#startupCeiling,
                  this.#snapshot.stream?.video.height,
                ) !== null,
            }),
          });
        } else {
          this.#update({ quality });
        }
      },
      this.#snapshot.subtitleId,
      {},
      "switching",
    );
  }

  /**
   * Plays at `rate` times normal speed, clamped to `[0.5, 2]`. While handed off to another device
   * or following a group session, playback stays at normal speed (`1`).
   */
  setPlaybackRate(rate: number): void {
    if (this.#disposed) return;

    const next =
      this.#handedOff || this.#request.session() ? NORMAL_SPEED : clampPlaybackSpeed(rate);

    if (this.#element.playbackRate !== next) this.player.setPlaybackRate(next);

    if (next !== this.#snapshot.playbackRate) this.#update({ playbackRate: next });
  }

  #applyPlaybackRate(): void {
    if (this.#handedOff || this.#request.session()) return;

    const rate = this.#snapshot.playbackRate;

    if (this.#element.playbackRate !== rate) this.player.setPlaybackRate(rate);
  }

  #changeChoices(
    apply: () => void,
    subtitleBefore: string | null,
    target: RenegotiateTarget = {},
    preparingStage?: PreparingStage,
  ): void {
    const qualityBefore = this.#snapshot.quality;

    apply();
    this.#choicesVersion += 1;

    const playback = this.#playback;

    if (playback === null) {
      const play = this.#current;

      if (
        preparingStage !== undefined &&
        play !== null &&
        PlaybackPhase.$is("Preparing")(this.#snapshot.phase)
      ) {
        const resolved = this.#renegotiateTarget(target);

        void this.#negotiate(play, resolved.positionMs, {
          autoplay: resolved.play ?? this.#intent(true),
          replacing: "other",
          stage: preparingStage,
        });
      }

      return;
    }

    const resolved = this.#renegotiateTarget(target);
    const revert = (): void => this.#revertToLoaded(subtitleBefore, qualityBefore);

    void this.#renegotiate(playback, resolved.positionMs, this.#snapshot.audioStreamIndex, {
      play: resolved.play,
      revert,
      stage: preparingStage,
    });
  }

  #revertToLoaded(subtitleBefore: string | null, qualityBefore: QualityChoice): void {
    const burnIn = this.#loadedBurnIn;
    const shown = this.#snapshot.subtitleId;
    const before = this.#burnInTrack(subtitleBefore) === null ? subtitleBefore : null;

    this.#burnIn = burnIn;
    this.#choicesVersion += 1;
    this.#update({
      quality: this.#snapshot.loadedQuality ?? qualityBefore,
      subtitleId: this.#burnInTrack(shown) === burnIn ? shown : (burnIn ?? before),
    });
  }

  /**
   * Tries again from where playback stopped, with the current start's ticket; one the server
   * refuses as expired leads to a new start.
   */
  retry(): void {
    if (this.#handedOff) return;
    this.#recoveries = 0;
    this.#stallWatch = StallWatchdog.watching(this.player.positionMs(), performance.now());

    const play = this.#current;

    if (play === null) {
      void this.start();

      return;
    }

    this.#diagnostics?.recorder.intent();
    void this.#negotiate(play, this.player.positionMs());
  }

  readonly #onFirstFrame = (): void => {
    this.#diagnostics?.recorder.reached("firstFrame");
    this.#applyPlaybackRate();
    this.#startupTarget = null;

    if (isPlaying(this.#snapshot.phase)) return;

    performance.mark(PLAYBACK_MARKS.firstFrame, { detail: { mode: this.#snapshot.stream?.mode } });
    this.#update({ phase: PlaybackPhase.Playing() });
  };

  readonly #onPlaying = (): void => {
    this.#recoveries = 0;
    this.#playedSinceMove = true;

    if (
      this.#autoObservation !== null &&
      !this.#autoObservation.saved &&
      this.#autoObservation.lastAtMs === null
    ) {
      this.#autoObservation.lastPositionMs = this.player.positionMs();
      this.#autoObservation.lastAtMs = performance.now();
      this.#autoObservation.continuousMs = 0;
    }

    this.#onSettled();
    this.#onFirstFrame();
  };

  readonly #onSettled = (): void => {
    if (this.#attached !== null) this.#loading = null;
  };

  readonly #onSeeking = (): void => {
    this.#playedSinceMove = false;

    if (this.#autoObservation !== null && !this.#autoObservation.saved) {
      this.#autoObservation.continuousMs = 0;
      this.#autoObservation.lastPositionMs = null;
      this.#autoObservation.lastAtMs = null;
    }

    this.#onSettled();
  };

  #startReporting(play: StartedPlay): void {
    if (this.#reporting !== null) return;

    this.#reporting = ProgressReport.reportProgress(
      this.#services.play.report,
      play.start,
      this.output,
      { session: this.#request.session },
    );
  }

  #startDiagnostics(): void {
    if (this.#disposed || this.#diagnostics !== null) return;

    const scope = Scope.makeUnsafe();

    const started = Effect.runSyncExit(
      Scope.provide(scope)(
        PlayerDiagnostics.reportDiagnostics(this.player, {
          platform: "web",
          playback: () => Option.fromNullishOr(this.#playback),
          bufferedAheadSeconds: () => bufferedAheadSeconds(this.#element),
          frames: () => frameCounts(this.#element),
          send: this.#services.sendDiagnostics,
        }),
      ),
    );

    if (Exit.isSuccess(started)) {
      const recorder = started.value;

      this.#diagnostics = {
        recorder,
        scope,
        stopDrift: sampleDrift(this.#element, recorder.record),
      };
    }
  }

  #closeDiagnostics(): void {
    const diagnostics = this.#diagnostics;

    this.#diagnostics = null;

    if (diagnostics !== null) {
      diagnostics.stopDrift();
      diagnostics.recorder.close();
      void Effect.runPromiseExit(Scope.close(diagnostics.scope, Exit.void));
    }
  }

  async #closeReporting(): Promise<void> {
    const stop = this.#reporting;

    this.#reporting = null;

    if (stop !== null) await stop();
  }

  /** Stops playback, reports where it stopped, stops the stream, and frees the element. */
  dispose(): void {
    if (this.#disposed) return;

    void this.#closeReporting();
    this.#closeDiagnostics();

    const current = this.#playback;

    // A navigation that unmounts the player may unload the page next, so the stop goes out now.
    if (current !== null) Playback.stopNow(current);

    this.#disposed = true;
    this.#startupTarget = null;
    clearInterval(this.#stallTimer);
    this.#network?.removeEventListener("change", this.#onNetworkChange);
    this.#element.removeEventListener("playing", this.#onPlaying);
    this.#element.removeEventListener("loadeddata", this.#onFirstFrame);
    this.#element.removeEventListener("pause", this.#onSettled);
    this.#element.removeEventListener("seeking", this.#onSeeking);
    this.#element.ownerDocument.defaultView?.removeEventListener("pagehide", this.#onPageHide);
    this.#element.ownerDocument.defaultView?.removeEventListener("pageshow", this.#onPageShow);
    this.player.dispose();
    this.#retimer.dispose();
    this.#detach();
    this.#listeners.clear();
  }
}
