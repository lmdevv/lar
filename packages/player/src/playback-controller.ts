import type { FollowerPlayer } from "@lar-media/contracts/follower";
import { PlayerObservation } from "@lar-media/contracts/diagnostics";
import type { FollowerPlayerEvent } from "@lar-media/contracts/follower-policy";
import type { MusicStreamProfile } from "@lar-media/contracts/music-playback";
import { PlayerDiagnostics } from "@lar-media/sdk/effect";
import { measureClockOffset } from "@lar-media/sdk/promise";
import { Effect, Exit, Fiber, Result, Schema } from "effect";

import type {
  EngineErrorReason,
  EngineEvent,
  EngineKind,
  LocalEngineKind,
  PlayerEngine,
} from "./engine";
import type { LoadedPlayback } from "./device-reports";
import { livePosition } from "./live-position";
import type { PositionSnapshot } from "./live-position";
import { isStreamRefused, mediaBaseUrl, probeMediaHealth, waitForMedia } from "./media-health";
import type { MediaSessionHandlers, NowPlayingTrack } from "./media-session";
import { heardBetween, heardToCountMs } from "./play-count";
import {
  attached,
  engineFailed,
  scheduleWithTimer,
  stallStarted,
  waitEnded,
  type PlaybackReports,
  type ReportedPlayback,
  type StartWait,
  type WaitEndedBy,
} from "./playback-reports";
import { followingIndex, nextIndex, previousIndex } from "./queue-order";
import type { RepeatMode } from "./queue-order";
import type { NativeSleep } from "./sleep";
import { SourceUnreachable } from "./source-resolver";
import type {
  PlayableTrack,
  ResolvedSource,
  SourceReach,
  SourceResolver,
  StreamRefused,
} from "./source-resolver";
import { chooseEngine, chooseGaplessProfile, chooseStreamProfile } from "./stream-quality";
import type { MseSupport, StreamQuality } from "./stream-quality";

/** Save where playback stands this often while it plays, for the next page load. */
const RESUME_SAVE_MS = 15_000;

/** Keep the playing start again once this much more of it was heard, so a closed page loses less. */
const KEEP_EVERY_MS = 5_000;

/** Ended starts this device keeps for the listening log at most until they are sent, the newest. */
const UNSENT_KEPT = 1000;

/** Ended starts one `music.play.end` takes at most, as the core accepts. */
const LISTENS_PER_CALL = 50;

/** Ask for the following song's ticket this far before the playing one ends. */
const PRELOAD_LEAD_MS = 20_000;

/** How long a jump sent from here may go unconfirmed before the server's entry stands again. */
const JUMP_GRACE_MS = 10_000;

/** A Connect request's position this close to where the song is leaves it there (ADR 0018). */
const STEER_TOLERANCE_MS = 250;

/** How close to its end a song counts as played to its end, as a session's follower counts it. */
const END_SLACK_MS = 500;

/**
 * How long a song that played must stay silent, while the listener wants it playing, before the
 * wait counts as a stall, about the shortest gap a listener notices. An engine waits a few
 * milliseconds at a seek within what it holds. A seek that opens the stream again waits for a
 * request and its first audio.
 */
const STALL_NOTICE_MS = 250;

const AUTOPLAY_BLOCKED_MESSAGE = "Tap play to start here";

const MEDIA_OFFLINE_MESSAGE = "Can't reach the media server. Retrying…";

const STREAM_REFUSED_MESSAGE = "The media server refused this song's stream";

/** A song as the player plays and shows it. */
export interface Track extends PlayableTrack, NowPlayingTrack {
  /** The codec the scanner recorded, such as `FLAC`. */
  readonly codec: string;
  readonly albumId?: string;
  readonly lossless: boolean;
}

interface SleepEnd {
  readonly target:
    | { readonly mode: "song"; readonly itemKey: string }
    | { readonly mode: "album"; readonly albumId: string };
  readonly finish: (itemKey: string) => Promise<boolean>;
}

/** One entry of the queue: its own id, which commands address it by, and its song. */
export interface QueueEntry<T extends Track = Track> {
  readonly itemId: string;
  /** Added by autoplay when the queue ran out, not by the listener. */
  readonly autoplay: boolean;
  readonly track: T;
}

/** The listener's queue as the core keeps it (`music.queue.get` and every `music.queue.list` page). */
export interface QueueState<T extends Track = Track> {
  /** Queue revision from the core; absent for local queues. */
  readonly revision?: number | undefined;
  /** Every entry the listener may play, in play order. */
  readonly entries: ReadonlyArray<QueueEntry<T>>;
  /**
   * Whether `entries` is the queue's whole listing at the revision of this state, every page in
   * and read at that revision (`queueStateOf`). False while the pages load again, as after a new
   * queue, or while they hold another revision, as a page whose subscription retries keeps its
   * last answer; `entries` may then lack `current`. A whole listing lacks `current` only when the
   * core leaves that entry out, as it does an entry whose song the listener may no longer play.
   */
  readonly complete: boolean;
  /** The entry playing; null for an empty queue. */
  readonly current: string | null;
  readonly shuffle: boolean;
  readonly repeat: RepeatMode;
  readonly autoplay: boolean;
}

/** What the engine is doing, as the UI sees it. */
export type EngineStatus = "idle" | "loading" | "playing" | "paused" | "buffering" | "error";

const StationId = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]+$/)).pipe(
  Schema.brand("Id<radioStations>"),
);

const isStationId = Schema.is(StationId);

const RADIO_CONTROLS = {
  playPause: true,
  timedSleep: true,
  progress: false,
  seek: false,
  previous: false,
  next: false,
  shuffle: false,
  repeat: false,
  endSleep: false,
  gapless: false,
  crossfade: false,
  connect: false,
  jam: false,
} as const;

/** This device's station. Paused and failed stations can be reopened at the live edge. */
export interface RadioState {
  readonly stationId: typeof StationId.Type;
  readonly status: Exclude<EngineStatus, "idle">;
  readonly durationMs: null;
  readonly controls: typeof RADIO_CONTROLS;
}

/**
 * One connection to Lar's radio proxy. Play reports failures as "error" and interruptions as
 * "paused". Close cancels pending work and releases the stream, even during startup.
 */
export interface RadioStream {
  /** Optional background timer for this stream. Report "paused" once its deadline lands. */
  readonly nativeSleep?: NativeSleep;
  readonly play: (volume: number, report: (status: RadioState["status"]) => void) => void;
  readonly setVolume: (volume: number) => void;
  readonly close: () => void;
}

/** Local player state the core does not hold. Replaced, never mutated. */
export interface ControllerSnapshot {
  /** While tuned, the song engine is idle and the queue stays subscribed in the background. */
  readonly radio: RadioState | null;
  readonly engineStatus: EngineStatus;
  /** Queue and song errors are hidden while the station reports its own status. */
  readonly error: string | null;
  readonly mediaOnline: boolean;
  /** Whether the current song should play when the media server answers again. */
  readonly resumeAfterOutage: boolean;
  readonly quality: StreamQuality;
  readonly autoplayBlocked: boolean;
  /** The engine that plays (or will play) the audio: one of this device's own, or `cast`. */
  readonly engine: EngineKind;
  readonly volume: number;
  /**
   * The entry this player plays: the core's, or one this player moved to and the core has not
   * confirmed yet. Null for an empty queue.
   */
  readonly current: string | null;
  /**
   * How many times the position jumped here by a seek, so Connect's reports can tell a jump from
   * playback moving on (ADR 0018).
   */
  readonly seeks: number;
  /**
   * The entry the engine plays, and the load that gave it its source, once that load is done, so a
   * group session's follower starts on it; null while nothing is loaded, a load is on its way, or
   * the song failed. Moving on to the preloaded song by itself keeps the load.
   */
  readonly ready: LoadedReady | null;
  /**
   * The Cast receiver this device plays through, by its name (null when it has none), or null
   * while this device plays itself (ADR 0018).
   */
  readonly cast: { readonly receiver: string | null } | null;
}

/** Where an entry of a group session stands on its clock now, and whether the session plays. */
export interface SessionStart {
  readonly positionMs: number;
  readonly playing: boolean;
}

/** The entry an engine plays, and the load that gave the engine its source. */
export interface LoadedReady {
  readonly itemId: string;
  readonly load: number;
}

/**
 * How the player follows a group session instead of the listener's own queue (ADR 0017). The
 * session's queue reaches `sync` like any queue, its playing entry first; the session decides
 * where each entry starts and whether it plays, and the system's media controls move it.
 */
export interface SessionMode {
  readonly sessionId?: string;
  /** Where `itemId` stands now on the session's clock, and whether the session plays. */
  readonly startAt: (itemId: string) => SessionStart;
  /** The lock screen's and media keys' moves, which go to the session. */
  readonly controls: MediaSessionHandlers;
}

/** The engine of a Cast receiver, which keeps a volume of its own that its own remote changes. */
export interface ReceiverEngine extends PlayerEngine {
  /** The receiver's volume now, from 0 to 1. */
  volume(): number;
  /** Calls `listener` with the receiver's volume each time it changes. Returns the stop. */
  watchVolume(listener: (volume: number) => void): () => void;
}

/**
 * A Cast receiver this device drives, which plays the queue instead of this device's own engine
 * (ADR 0018). The controller loads each song into its engine as into its own.
 */
export interface Receiver {
  readonly engine: ReceiverEngine;
  /** The receiver's name, as the sender reads it off the device; null when it has none. */
  readonly name: string | null;
  /** The stream profile a song plays at on the receiver. */
  readonly profileFor: (track: Track) => MusicStreamProfile;
}

/** What this device plays, as Connect hears it (ADR 0018). */
export interface PlayingHere {
  readonly trackId: string;
  readonly itemId: string;
  /** Whether it plays, or means to once its song loads; false while paused. */
  readonly playing: boolean;
  readonly positionMs: number;
}

/** Where and how a new queue starts: from `positionMs` into its first song, playing or paused. */
export interface StartAt {
  readonly positionMs: number;
  readonly playing: boolean;
}

/** The core's current queue entry as this device knows it: a Connect move lands on it (ADR 0018). */
export type QueueCurrent =
  /** The queue has not arrived yet, or its listing is not whole and does not hold it yet. */
  | { readonly kind: "unknown" }
  | { readonly kind: "empty" }
  /** The whole listing leaves it out: its song is one the listener may not play. */
  | { readonly kind: "hidden" }
  | { readonly kind: "entry"; readonly itemId: string; readonly trackId: string };

/** Builds the audio engines; the controller switches between them as quality and support allow. */
export interface EngineFactory {
  /** What the gapless MSE engine can play here, or null when it cannot run (HTML audio only). */
  readonly mse: MseSupport | null;
  readonly create: (kind: LocalEngineKind) => PlayerEngine;
}

/**
 * The system's now-playing surface: the lock screen, notifications, and hardware media keys. The
 * web routes it through the Media Session API (`media-session.ts`).
 */
export interface NowPlayingControls {
  /** Routes system media controls to `handlers`, or detaches them when `handlers` is null. */
  readonly setHandlers: (handlers: MediaSessionHandlers | null) => void;
  /** Shows `track` at `positionMs`, or clears the surface when nothing plays here. */
  readonly show: (track: NowPlayingTrack | null, playing: boolean, positionMs: number) => void;
  /**
   * Called synchronously as a new choice starts, before the controller acts on it, whoever made it:
   * the listener, the system media controls, or Connect. A choice plays or pauses against what
   * plays here, picks a song to play, or lets go of playback here. A seek, a skip, and a Connect
   * request that leaves playing or paused as it is carry the choice before them and never call it.
   * A phone's system commands reach it late, so it orders them against these, and a press older
   * than the newest choice applies to nothing (ADR 0018). The web's arrive in order and ignore it.
   */
  readonly commanded: () => void;
}

/** The core's music commands the player sends. Each rejects with the SDK's tagged errors. */
export interface MusicCommands {
  /**
   * `music.queue.play`: replaces the queue and answers the entry that plays. `shuffle` turns
   * shuffle on or off in the same write; undefined keeps it as it is.
   */
  readonly play: (
    trackIds: ReadonlyArray<string>,
    index: number | undefined,
    shuffle: boolean | undefined,
  ) => Promise<{ readonly current: string }>;
  /**
   * `music.tracks.get`: a song's details, so a new queue's first song starts as soon as its ticket
   * answers, before the queue that holds it arrives.
   */
  readonly track: (trackId: string) => Promise<Track>;
  /** `music.queue.jump` returns its committed revision when requested. Local queues sync directly. */
  readonly jump: (
    itemId: string,
    options?: { readonly withRevision: true },
  ) => Promise<number | null | void>;
  /**
   * `music.play.report`: records a start the listener heard enough of in their history
   * (`heardToCountMs`). `startedAt` is when that start began playing, in milliseconds since the
   * Unix epoch, for a play a device keeps until the server answers; the server stamps its own time
   * on the rest.
   */
  readonly report: (trackId: string, playbackId: string, startedAt: number) => Promise<void>;
  /**
   * `music.play.end`: records how starts ended in the listening log, each once however often it is
   * sent. `clockOffsetMs` is how far the server's clock runs ahead of this device's, which the
   * server moves their times by.
   */
  readonly end: (listens: ReadonlyArray<EndedListen>, clockOffsetMs: number) => Promise<void>;
  /** `core.server.time`: the server's clock, in milliseconds since the Unix epoch. */
  readonly serverTime: () => Promise<number>;
}

/**
 * How one start of a song ended: `finished` played to its end, `skipped` gave way to another song
 * before its end, and `stopped` ended there with nothing after it, as playback moving to another
 * device, or the page or app closing.
 */
export type ListenEnd = "finished" | "skipped" | "stopped";

/** One start of a song as the listening log records it (`music.play.end`), by this device's clock. */
export interface EndedListen {
  readonly trackId: string;
  /** The `music.play.start` playback it first played from; null for a copy on this device. */
  readonly playbackId: string | null;
  /** When it first played, in milliseconds since the Unix epoch. */
  readonly startedAt: number;
  /** When it ended; for a start a player had open when it closed, when it was last kept. */
  readonly endedAt: number;
  /** Song time heard, in whole milliseconds, as the player counts it toward a play. */
  readonly heardMs: number;
  readonly end: ListenEnd;
  /** Added to the queue by autoplay, not by the listener. */
  readonly autoplay: boolean;
  /** Played while following a group session. */
  readonly session: boolean;
  /** The device's offset from UTC when it first played, in minutes east. */
  readonly utcOffsetMinutes: number;
}

/**
 * Where this device keeps the starts it has not sent to the listening log yet, so a page or app
 * that closes mid-song loses at most a few seconds of it, and sends the rest at the next launch.
 */
export interface ListenStore {
  /**
   * Takes what players of this person here left when they closed: the ended starts they had not
   * sent, and the start each had open, as it stood when last kept. Each goes to one player, and
   * stays kept until that player keeps its own. An unreadable store answers none. Never rejects.
   */
  readonly takeLeft: () => Promise<ReadonlyArray<EndedListen>>;
  /**
   * Keeps this player's ended starts not sent yet and its open start as if it stopped now,
   * replacing what this player kept before.
   */
  readonly keep: (listens: ReadonlyArray<EndedListen>) => void;
  /** Releases any browser resources held by this store (such as a `BroadcastChannel`). */
  readonly close?: () => void;
}

/** Where playback stood when the page last saved it. */
export interface ResumePoint {
  readonly itemId: string;
  readonly positionMs: number;
}

/** The synced settings the player follows (D36): per person, and per device. */
export interface PlayerSettings {
  readonly quality: StreamQuality;
  readonly volume: number;
  /** Off plays through HTML audio, which leaves a short gap between songs. */
  readonly gapless: boolean;
}

/** What the controller needs from its host besides the core and the engine. */
export interface ControllerEnvironment {
  /** Creates a fresh local stream for each tune and resume, addressed only by station id. */
  readonly radio?: ((stationId: RadioState["stationId"]) => RadioStream) | undefined;
  /** Answers `audio.canPlayType(mimeType) !== ""`. */
  readonly canPlay: (mimeType: string) => boolean;
  /** Milliseconds since the Unix epoch. */
  readonly now: () => number;
  /**
   * Milliseconds on a clock that never jumps or runs backwards (`performance.now()`), to move the
   * position on between the engine's reports.
   */
  readonly monotonicNow: () => number;
  readonly settings: PlayerSettings;
  /** Saves a changed quality setting on this device. */
  readonly saveQuality: (quality: StreamQuality) => void;
  /** Saves a changed volume on this device. */
  readonly saveVolume: (volume: number) => void;
  readonly nowPlaying: NowPlayingControls;
  /** The line the player shows for a failed call, such as `messageOf`. */
  readonly describe: (cause: unknown) => string;
  /** Where this device keeps its place in the playing song across page loads. */
  readonly resume: {
    readonly load: () => ResumePoint | null;
    readonly save: (point: ResumePoint | null) => void;
  };
  /** Where this device keeps the starts it has not sent to the listening log yet. */
  readonly listens: ListenStore;
  /** The device's offset from UTC at `at`, in minutes east (`-new Date(at).getTimezoneOffset()`). */
  readonly utcOffsetMinutes: (at: number) => number;
  /** Where the player reports what happened to each start of a song it streams. */
  readonly reports: PlaybackReports;
  /** Apple hardware identifier (such as `AppleTV5,3` or `iPhone15,2`) when known; omitted on web. */
  readonly deviceModel?: string | null | undefined;
  /**
   * Runs `run` once after `ms` and answers how to cancel it, with `setTimeout` by default. A stall's
   * first line waits on it.
   */
  readonly schedule?: (run: () => void, ms: number) => () => void;
}

/** How a start began playing, which its row in the listening log keeps. */
type Began = Pick<
  EndedListen,
  "playbackId" | "startedAt" | "autoplay" | "session" | "utcOffsetMinutes"
>;

/**
 * How much of one start of a song the listener heard, toward recording it in history and in the
 * listening log. A load of the same song that goes on with it, as for a fresh ticket or a move to
 * a receiver, keeps it.
 */
interface Listen {
  /** Song time heard so far, in milliseconds, as the engine's reports count it (`heardBetween`). */
  readonly heardMs: number;
  /**
   * Where the song stood at the engine's last report, or where the player put it by a load or a
   * seek: the next report counts what was heard from here.
   */
  readonly fromMs: number;
  /** How it began, once it first played; null until it plays. */
  readonly began: Began | null;
  /** Whether history recorded it. */
  readonly recorded: boolean;
  /**
   * Whether it ended, as the listening log records it. The song may still play on, as a replay of
   * the last song of the queue does: that begins no other start until another load.
   */
  readonly ended: boolean;
  /**
   * The playback of its first stream's ticket, which names the start in diagnostics reports: a
   * fresh ticket or a fallback starts another playback of the same start. Null until a stream's
   * ticket answers.
   */
  readonly firstPlaybackId: string | null;
}

/** A start nothing of which was heard yet. */
const NEW_LISTEN: Listen = {
  heardMs: 0,
  fromMs: 0,
  began: null,
  recorded: false,
  ended: false,
  firstPlaybackId: null,
};

/**
 * The listening log's row for `listen`, a start of `entry`'s song, ended as `end` at `endedAt`;
 * null for one that never played, or ended already.
 */
const endedListen = (
  entry: QueueEntry,
  listen: Listen,
  end: ListenEnd,
  endedAt: number,
): EndedListen | null =>
  listen.began === null || listen.ended
    ? null
    : {
        ...listen.began,
        trackId: entry.track.id,
        endedAt,
        heardMs: Math.round(listen.heardMs),
        end,
      };

/** The queue entry the engine holds. */
interface LoadedEntry {
  readonly entry: QueueEntry;
  /** The profile requested for this entry; null until its source resolves. */
  readonly profile: MusicStreamProfile | null;
  readonly url: string | null;
  /** See `ResolvedSource.renewAt`; null until its source resolves. */
  readonly renewAt: number | null;
  /** The start its ticket came from; null until its source resolves. */
  readonly playbackId: string | null;
  /** See `ResolvedSource.origin`; null until its source resolves. */
  readonly origin: ResolvedSource["origin"] | null;
  /** How much of its start the listener heard, and whether history recorded it. */
  readonly listen: Listen;
}

interface PreloadedEntry extends ResolvedSource {
  readonly entry: QueueEntry;
}

/** The preload the player calls for at one moment: the entry that plays next and its stream. */
interface PreloadRequest {
  /** The load it follows. A reload, or another song, starts a new one. */
  readonly generation: number;
  readonly entry: QueueEntry;
  readonly engine: EngineKind;
  readonly profile: MusicStreamProfile;
}

/**
 * The event a session's follower hears for each engine event, or null for one it does not follow.
 * Moving on to the preloaded song ends the song the follower follows.
 */
const FOLLOWER_EVENTS: Readonly<Record<EngineEvent["type"], FollowerPlayerEvent | null>> = {
  playing: "playing",
  paused: "paused",
  waiting: "waiting",
  ended: "ended",
  advanced: "ended",
  time: null,
  error: null,
};

/** Whether two preload requests ask for the same stream after the same load. */
const samePreload = (a: PreloadRequest, b: PreloadRequest): boolean =>
  a.generation === b.generation &&
  a.entry.itemId === b.entry.itemId &&
  a.engine === b.engine &&
  a.profile === b.profile;

/** A group session's follower of one entry, and how it hears that entry's engine events. */
interface FollowerListener {
  readonly itemId: string;
  readonly listener: (event: FollowerPlayerEvent) => void;
}

/** A move to another entry sent from here, which the core has not confirmed yet. */
interface PendingJump {
  readonly itemId: string;
  readonly sentAt: number;
  /** While a shared jump is being written, even its destination can be an earlier skip. */
  confirmAt?: "writing" | number | undefined;
}

/** What a load of a song gets: its source, or why nothing can play it. */
type Requested = Result.Result<ResolvedSource, StreamRefused | SourceUnreachable>;

/**
 * The song a new queue opens on, started while `music.queue.play` writes the queue: its details,
 * then its source. `started` is null when either failed; the queue's own entry then loads it as
 * before.
 */
interface EarlyStart {
  readonly pausedFor: (trackId: string) => boolean;
  /** The song guessed: the one at the index the play named. */
  readonly trackId: string;
  /** The entry `music.queue.play` answered; null until it answers. */
  readonly itemId: string | null;
  readonly started: Promise<{ readonly track: Track; readonly source: Requested } | null>;
  /** When the listener asked for it, on the monotonic clock: its startup counts from here. */
  readonly askedAt: number;
}

/** Why the player asked for a fresh ticket for the song it plays, as its report says. */
type RenewalTrigger = Extract<PlayerObservation, { readonly _tag: "TicketRenewal" }>["trigger"];

/** A fresh ticket the loaded start waits for: why it was asked for, and the playback it renews. */
interface Renewal {
  readonly trigger: RenewalTrigger;
  readonly target: ReportedPlayback;
}

/**
 * Plays the listener's queue on this device. The core holds the queue and the entry playing
 * (`music.queue.*`); this device holds whether it plays and where in the song (D62). Connect
 * moves playback here and away, and plays, pauses, or seeks it, through `playCurrentAt`,
 * `playTracksAt`, `steer`, and `release` (`connect-player.ts`, ADR 0018).
 *
 * Every request that waits on the network carries what it was made for, and its answer, a
 * failure included, applies only while that still holds: a ticket its load's generation, a
 * preload the entry and stream it asked for, a jump its own pending move, and a history report
 * its start. A new queue's answer plays its entry as the listener's newest choice says, not as
 * when the queue was sent, unless Connect let go of this device meanwhile; an entry the new queue
 * loaded before the answer plays or pauses as that choice says too. The media server's
 * recovery loads whatever entry is current once it answers. The engine's own events follow the
 * same rule: they belong to the load that gave the engine its source, and a later load, or an
 * unload, makes them stale until that load hands the engine its new source.
 */
export class PlaybackController {
  readonly #commands: MusicCommands;
  readonly #sources: SourceResolver;
  readonly #engines: EngineFactory;
  #engine: PlayerEngine;
  readonly #env: ControllerEnvironment;
  readonly #listeners = new Set<() => void>();
  readonly #positionListeners = new Set<() => void>();
  /** What runs as the listener acts here, before the action: {@link onListenerAction}. */
  readonly #listenerActions = new Set<() => void>();
  #snapshot: ControllerSnapshot;

  #queue: QueueState | null = null;
  #pendingJump: PendingJump | null = null;
  /** The last move sent from here, even once the core's sync no longer waits for it. */
  #latestMove: PendingJump | null = null;
  #wantPlaying = false;
  /**
   * Whether the listener last chose to play, here or through Connect. `#wantPlaying` also follows
   * what the player does by itself, as stopping at the end of the queue; a new queue starts as the
   * listener chose.
   */
  #chosen = false;
  /**
   * Whether a play or pause this player sent its engine, which changed what the engine does, has
   * yet to be answered by the engine's next play, pause, end, or failure event. Meanwhile Connect
   * reports the engine's own answer ({@link reportedHere}). Every engine play and pause goes through
   * `#enginePlay` and `#enginePause`; a call that changed nothing raises nothing, since no event
   * answers it.
   */
  #unanswered = false;
  /** Bumped by every change of `#unanswered`, so a call's cleanup knows whether another ran. */
  #unansweredVersion = 0;
  #gapless: boolean;
  #resumeAt: ResumePoint | null;
  #loaded: LoadedEntry | null = null;
  #preloaded: PreloadedEntry | null = null;
  /** The preload request in flight, if any. */
  #preloading: PreloadRequest | null = null;
  /** The new queue's first song, started ahead; the next load of that song takes it. */
  #early: EarlyStart | null = null;
  /** A wait to hear the loaded start: its startup, or a stall after it played. */
  #wait: StartWait | null = null;
  /**
   * Cancels the report that the stall under way began, which goes out once the stall has lasted
   * `STALL_NOTICE_MS`; null when no stall waits for it.
   */
  #stallNotice: (() => void) | null = null;
  /**
   * The fresh ticket the loaded start waits for, which a reload of the same start, as after a
   * seek, goes on waiting for.
   */
  #renewal: Renewal | null = null;
  #generation = 0;
  /** The load whose source the engine plays; its events count only while it is `#generation`. */
  #engineGeneration = 0;
  #sample: PositionSnapshot = { positionMs: 0, updatedAt: 0, playing: false };
  readonly #transcode = new Set<string>();
  #mseFailed = false;
  #renewed: string | null = null;
  /**
   * Entries skipped one after another because nothing could play them, since a song last played
   * here or the listener last asked for one.
   */
  readonly #skipped = new Set<string>();
  #loading = false;
  /**
   * Bumped each time this player lets go of the listener's queue, so a play whose queue answers
   * after does not start here.
   */
  #handOffs = 0;
  /** The group session this player follows, or null while it plays the listener's own queue. */
  #session: SessionMode | null = null;
  /**
   * In a session, the entry the engine moved on from by itself, to the preloaded one the session
   * has not moved to yet (`#pendingJump`); null otherwise.
   */
  #aheadOf: string | null = null;
  /** The listener's own place, kept while a session plays, to show again once it ends. */
  #ownPlace: ResumePoint | null = null;
  /**
   * The song the engine plays goes on as the new session's first song, as when the listener starts
   * a session from it, until the session's first entry arrives.
   */
  #adopting = false;
  /** A song that ended before the Jam named the track it adopted. */
  #adoptionEnd: number | null = null;
  #rate = 1;
  /** Session followers listening for the events of the entry each follows. */
  readonly #followers = new Set<FollowerListener>();
  #unsubscribeEngine: (() => void) | null = null;
  /** The Cast receiver the queue plays through instead of this device's engine; null for none. */
  #receiver: Receiver | null = null;
  /** The volume of this device's own engine, which a receiver's volume never replaces. */
  #localVolume: number;
  #connection: { readonly stream: RadioStream; readonly sleep: NativeSleep | undefined } | null =
    null;
  #suspended: (Pick<LoadedEntry, "entry" | "listen"> & { readonly stoppedAt: number }) | null =
    null;
  #sleepGain = 1;
  #radioSleepDue: (() => boolean) | null = null;
  #sleepPause: number | null = null;
  #sleepEnd: SleepEnd | null = null;
  #unwatchVolume: () => void = () => {};
  #healthFiber: Fiber.Fiber<void, unknown> | null = null;
  #stop: (() => void) | null = null;
  /** Ended starts not sent to the listening log yet, oldest first; each leaves once it lands. */
  #unsent: ReadonlyArray<EndedListen> = [];
  /** The ended starts a `music.play.end` call carries now, which no other call sends meanwhile. */
  readonly #sending = new Set<EndedListen>();
  /** The playing start's heard time when it was last kept. */
  #keptHeardMs = 0;
  /**
   * Where this player is in taking what players before it left in the store. It keeps nothing
   * until it took them, so its own keep can't write over them.
   */
  #left: "untaken" | "taking" | "taken" = "untaken";
  #leftRun = 0;

  constructor(
    commands: MusicCommands,
    sources: SourceResolver,
    engines: EngineFactory,
    env: ControllerEnvironment,
  ) {
    this.#commands = commands;
    this.#sources = sources;
    this.#engines = engines;
    this.#env = env;
    this.#gapless = env.settings.gapless;
    this.#resumeAt = env.resume.load();
    this.#localVolume = env.settings.volume;
    const engine = this.#localEngineFor(env.settings.quality);
    this.#engine = engines.create(engine);
    this.#engine.setVolume(env.settings.volume);

    this.#snapshot = {
      radio: null,
      engineStatus: "idle",
      error: null,
      mediaOnline: true,
      resumeAfterOutage: false,
      quality: env.settings.quality,
      autoplayBlocked: false,
      engine,
      volume: env.settings.volume,
      current: null,
      seeks: 0,
      ready: null,
      cast: null,
    };
  }

  /** The current local state. Stable between changes, for `useSyncExternalStore`. */
  getSnapshot = (): ControllerSnapshot => this.#snapshot;

  /**
   * Calls `listener` after every local state change, and after every {@link sync}, which may change
   * the queue alone. Returns the unsubscribe function.
   */
  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);

    return () => {
      this.#listeners.delete(listener);
    };
  };

  /**
   * Calls `listener` whenever the place in the song is set rather than moved on by time: a seek, a
   * load and where it starts, a play or a pause, a stall, an end, and each position the engine
   * reports. {@link positionMs} reads the new place. Returns the function that stops calling it.
   */
  onPosition = (listener: () => void): (() => void) => {
    this.#positionListeners.add(listener);

    return () => {
      this.#positionListeners.delete(listener);
    };
  };

  /**
   * Calls `callback` synchronously at the start of every action the listener takes here, before
   * it changes anything: {@link togglePlay}, {@link next}, {@link previous}, {@link seek},
   * {@link jump}, and {@link playTracks}, whether a screen, a shortcut, or the system media
   * controls asked, the system media controls' own play and pause, and following a group session
   * or going back to their own queue ({@link followSession}). Connect makes the requests seen so
   * far moot there (ADR 0018). What Connect itself applies, through `steer`, `playTracksAt`,
   * `playCurrentAt`, and `release`, never calls it. Returns the function that stops calling it.
   */
  onListenerAction(callback: () => void): () => void {
    this.#listenerActions.add(callback);

    return () => {
      this.#listenerActions.delete(callback);
    };
  }

  /**
   * Starts engine events, media keys, and saving the place in the song. Returns the function that
   * stops all of it and releases the audio.
   */
  start(): () => void {
    this.#stop?.();
    this.#unsubscribeEngine = this.#engine.subscribe(this.#onEngineEvent);

    if (this.#left === "untaken") {
      this.#left = "taking";
      void this.#takeLeft(++this.#leftRun).catch(() => undefined);
    }

    const saves = setInterval(() => {
      if (this.#snapshot.engineStatus === "playing") this.#saveResume();
    }, RESUME_SAVE_MS);

    // In a group session the system's controls move the session, as the player's own do.
    this.#env.nowPlaying.setHandlers({
      play: () => {
        if (this.#session !== null) this.#session.controls.play();
        else this.#systemControl("play");
      },
      pause: () => {
        if (this.#session !== null) this.#session.controls.pause();
        else this.#systemControl("pause");
      },
      next: () => {
        if (this.#session !== null) this.#session.controls.next();
        else void this.next();
      },
      previous: () => {
        if (this.#session !== null) this.#session.controls.previous();
        else void this.previous();
      },
      seekTo: (positionMs) => {
        if (this.#session !== null) this.#session.controls.seekTo(positionMs);
        else this.seek(positionMs);
      },
    });

    const stop = (): void => {
      this.#stop = null;
      this.#closeRadio();
      this.#update({ radio: null });
      this.#saveResume();
      this.#unsubscribeEngine?.();
      this.#unsubscribeEngine = null;
      clearInterval(saves);
      this.#env.nowPlaying.setHandlers(null);
      this.#env.nowPlaying.show(null, false, 0);
      this.#stopHealthProbe();
      this.#unload("stopped");
      this.#leftRun += 1;
      this.#left = "untaken";
      this.#env.listens.close?.();
    };

    this.#stop = stop;

    return stop;
  }

  /**
   * Brings the player in line with the core's queue after it changed: the listener's own, or in a
   * group session the session's (`followSession`).
   */
  sync(queue: QueueState): void {
    this.#queue = queue;

    if (this.#session !== null) {
      this.#syncSession(queue);

      return;
    }

    const pending = this.#pendingJump;

    if (pending !== null) {
      const confirmed =
        pending.confirmAt === undefined
          ? queue.current === pending.itemId || this.#env.now() - pending.sentAt > JUMP_GRACE_MS
          : queue.revision === undefined ||
            (pending.confirmAt !== "writing" && queue.revision >= pending.confirmAt);

      if (confirmed) this.#pendingJump = null;
    }

    if (this.#snapshot.radio !== null) {
      this.#notify();

      return;
    }

    if (this.#pendingJump === null) this.#follow(queue.current);
    else this.#loadPending();

    this.#dropStalePreload();
    this.#showNowPlaying();
    this.#notify();
  }

  /** Follows the settings after they changed on the server or on another device. */
  applySettings(settings: PlayerSettings): void {
    if (settings.volume !== this.#localVolume) {
      this.#localVolume = settings.volume;

      // A receiver keeps its own volume; this device's applies once it plays itself again.
      if (this.#receiver === null) {
        this.#applyVolume(settings.volume);
        this.#update({ volume: settings.volume });
      }
    }

    if (settings.quality !== this.#snapshot.quality) this.#takeQuality(settings.quality);

    if (settings.gapless !== this.#gapless) {
      this.#gapless = settings.gapless;
      this.#dropPreload();
    }
  }

  /**
   * Follows a group session instead of the listener's own queue, or goes back to it with null
   * (ADR 0017). Their own song stops where it was and waits, paused, until the session ends; the
   * session's queue then reaches `sync`, and the listener's own queue
   * again once it ends. Following another session starts over from its own queue. Each change is
   * the listener's action, so Connect's requests seen so far are moot ({@link onListenerAction}),
   * and a new queue still being written plays nothing once it answers.
   *
   * @param adopt - The listener started the session from the song the engine plays, where it
   *   stands: it goes on without a gap as the session's first song.
   */
  followSession(session: SessionMode | null, adopt = false): void {
    if (session === null && this.#session === null) return;

    this.#listenerActed();
    this.#handOffs += 1;

    if (this.#session === null) {
      this.#saveResume();
      this.#ownPlace = this.#snapshot.radio === null ? this.#env.resume.load() : this.#resumeAt;
    }

    this.#session = session;
    this.#closeRadio();
    this.#pendingJump = null;
    this.#latestMove = null;
    this.#aheadOf = null;
    this.#early = null;
    this.#skipped.clear();
    this.#setRate(1);
    this.#adopting = session !== null && adopt && this.#loaded !== null && !this.#loading;

    if (this.#adopting) {
      this.#dropPreload();

      return;
    }

    this.#unload("stopped");
    this.#queue = null;
    this.#choose(false);
    this.#update({
      radio: null,
      current: null,
      engineStatus: "idle",
      error: null,
      autoplayBlocked: false,
    });

    if (session === null) {
      // The listener's own song shows again where it stopped, paused, once their queue arrives.
      this.#resumeAt = this.#ownPlace;
      this.#ownPlace = null;
    }
  }

  /**
   * The player as a group session's follower of the entry `itemId` drives it (`@lar-media/contracts`
   * follower). Every reading and command is about `itemId`: once the engine moved on from it to
   * the preloaded entry by itself, the player reads as standing at its end, as it did, and a seek
   * back into it loads it again. Engine events reach the follower only while the engine plays
   * `itemId`, or moved on from it, and a seek it asks for answers `seeked` at once, as the engine
   * reports the target at once.
   */
  followerPlayer(itemId: string): FollowerPlayer {
    return {
      positionMs: () => this.#positionIn(itemId),
      isPaused: () => !this.#plays(itemId),
      isBuffering: () =>
        this.#holds(itemId) &&
        (this.#snapshot.engineStatus === "buffering" ||
          (this.#snapshot.engineStatus === "loading" && this.#wantPlaying)),
      playbackRate: () => this.#rate,
      setPlaybackRate: (rate) => {
        this.#setRate(rate);
      },
      seek: (positionMs) => {
        this.#seekIn(itemId, positionMs);
      },
      play: () => this.#playIn(itemId),
      pause: () => {
        this.#pauseIn(itemId);
      },
      subscribe: (listener) => {
        const follower: FollowerListener = { itemId, listener };

        this.#followers.add(follower);

        return () => {
          this.#followers.delete(follower);
        };
      },
      fixedRate: this.#engine.setPlaybackRate === undefined,
    };
  }

  /**
   * The live position in milliseconds, fresh on every call, so an animation frame can read it: the
   * engine's last report advanced by the time since while it plays, held while paused or buffering.
   */
  positionMs(): number {
    return this.#livePositionMs();
  }

  /**
   * The last position set for `itemId`, or zero if this device has no position for that entry.
   * Reads the sample without advancing it by the clock. Subscribe with {@link onPosition}.
   */
  sampledPositionMs(itemId: string): number {
    if (this.#loaded?.entry.itemId === itemId) return Math.round(this.#sample.positionMs);

    return this.#resumeAt?.itemId === itemId ? this.#resumeAt.positionMs : 0;
  }

  /**
   * Replaces the queue with `trackIds` and plays the one at `index` here. That song's ticket is
   * asked for while the core writes the queue, so it plays once the queue's answer and its ticket
   * are both in, without waiting for the new queue to arrive. A song this device holds a copy of
   * waits for the new queue to name it, as the core may open the queue on another. A queue command
   * that fails plays nothing. A pause chosen while the queue is written holds: the new queue starts
   * paused. `shuffle` turns shuffle on or off with the new queue, in the same command; undefined
   * keeps it as it is.
   */
  async playTracks(
    trackIds: ReadonlyArray<string>,
    index?: number,
    shuffle?: boolean,
  ): Promise<void> {
    if (this.#snapshot.radio !== null) return;
    this.#listenerActed();
    await this.#replaceQueue(trackIds, index, shuffle, () => null);
  }

  /**
   * Replaces the queue with `trackIds` and starts its first song here, as a Connect load of a song
   * or an album asks (ADR 0018), the way {@link playTracks} plays a list. Answers the entry the new
   * queue plays here, or null when none does: the queue command failed, or Connect let go of this
   * device while the queue was written.
   *
   * @param startAt - Where the first song starts and whether it plays, asked as the queue is sent
   *   and again once it answers: the load's newest ask, or null once a newer request or the
   *   listener replaced the load, when the queue starts as the listener last chose.
   */
  playTracksAt(
    trackIds: ReadonlyArray<string>,
    startAt: () => StartAt | null,
  ): Promise<string | null> {
    if (this.#snapshot.radio !== null) return Promise.resolve(null);

    return this.#replaceQueue(trackIds, 0, undefined, startAt);
  }

  async #replaceQueue(
    trackIds: ReadonlyArray<string>,
    index: number | undefined,
    shuffle: boolean | undefined,
    startAt: () => StartAt | null,
  ): Promise<string | null> {
    this.#env.nowPlaying.commanded();
    this.#unlockOutput();
    this.#skipped.clear();
    this.#chosen = startAt()?.playing ?? true;
    this.#update({ error: null });
    const picked = trackIds[index ?? 0];

    const pausedFor = (id: string) =>
      !(startAt()?.playing ?? this.#chosen) && trackIds.includes(id);

    const early = picked === undefined ? null : this.#startEarly(picked, pausedFor);

    this.#early = early;
    const releases = this.#handOffs;

    try {
      const { current } = await this.#commands.play(trackIds, index, shuffle);

      // Connect moved playback to another device meanwhile; the queue is its now.
      if (this.#handOffs !== releases) return null;

      const answered =
        early !== null && this.#early === early ? { ...early, itemId: current } : null;

      if (answered !== null) this.#early = answered;
      const at = startAt();

      if (at !== null) this.#choose(at.playing);
      this.#moveTo(current, this.#chosen, answered, at?.positionMs ?? 0);

      if (this.#queue?.current === current) this.#pendingJump = null;

      return current;
    } catch (error) {
      if (this.#handOffs !== releases) return null;

      if (this.#early === early) this.#early = null;
      this.#update({ error: this.#env.describe(error) });

      return null;
    }
  }

  /**
   * Primes the output for playback that starts after an await, such as a play button that loads
   * an album before {@link playTracks}. Call it synchronously in the tap, before any await: iOS
   * Safari lets audio start later only once it was started inside a gesture.
   */
  primeOutput(): void {
    if (this.#snapshot.radio === null) this.#unlockOutput();
  }

  /**
   * Tune locally, suspending the queue once across station changes. A Jam or Cast receiver
   * keeps its player. Returns false without disturbing playback when tuning is unavailable.
   */
  tuneRadio(stationId: string, keepPaused = false): boolean {
    const { radio } = this.#env;

    if (
      this.#stop === null ||
      radio === undefined ||
      this.#receiver !== null ||
      this.followsSession ||
      !isStationId(stationId)
    ) {
      return false;
    }

    this.#listenerActed();

    if (this.#snapshot.radio === null) {
      this.#releaseSong("continues");
      this.#stopHealthProbe();

      if (this.#sleepEnd !== null) this.setSleepGain(1);
      this.#sleepEnd = null;
      this.#stamp(0, false);
      this.#update({ current: null, mediaOnline: true, resumeAfterOutage: false });
    } else {
      this.#env.nowPlaying.commanded();

      if (!this.#closeRadio()) return false;
    }

    const current = this.#snapshot.radio;

    if (keepPaused && current?.status === "paused")
      this.#update({ radio: { ...current, stationId } });
    else this.#playRadio(stationId, radio);

    return true;
  }

  #playRadio(
    stationId: RadioState["stationId"],
    open: NonNullable<ControllerEnvironment["radio"]>,
  ): void {
    const connection = Result.getOrNull(
      Result.try(() => {
        const stream = open(stationId);

        // Distinct per connection so usePlaybackSleep rearms even when the device shares one timer.
        return { stream, sleep: stream.nativeSleep?.bind(stream) };
      }),
    );

    const state: RadioState = {
      stationId,
      durationMs: null,
      status: connection === null ? "error" : "loading",
      controls: RADIO_CONTROLS,
    };

    this.#connection = connection;
    this.#update({ radio: state, error: null, autoplayBlocked: false, engineStatus: "idle" });

    if (connection === null || this.#connection !== connection) return;

    const report = (status: RadioState["status"]) => {
      if (this.#connection !== connection) return;

      if ((status === "paused" || status === "error") && !this.#closeRadio()) return;
      const asleep = status === "error" && this.#radioSleepDue?.() === true;
      this.#update({ radio: { ...state, status: asleep ? "paused" : status } });
    };

    try {
      connection.stream.play(this.#snapshot.volume * this.#sleepGain, report);
    } catch {
      report("error");
    }
  }

  /** The queue entry Return to queue will restore, including a pending local selection. */
  readonly radioReturnId = (): string | null =>
    this.#snapshot.radio === null
      ? null
      : (this.#pendingJump?.itemId ?? this.#queue?.current ?? null);

  /** Close the station and show the latest synced queue, paused at this device's place. */
  returnToQueue(): void {
    if (this.#snapshot.radio === null) return;
    this.#listenerActed();
    this.#env.nowPlaying.commanded();

    if (!this.#closeRadio()) return;
    const current = this.radioReturnId();

    this.#update({ radio: null, current, engineStatus: current === null ? "idle" : "paused" });
    this.#follow(current);
  }

  /** The proxy may close the stream at the sleep deadline before the local timer fires. */
  setRadioSleepDue(due: (() => boolean) | null): void {
    this.#radioSleepDue = due;
  }

  /** The active stream's native timer, when it can fade while JavaScript is suspended. */
  get radioSleep(): NativeSleep | undefined {
    return this.#connection?.sleep;
  }

  /** Check at invocation time so a retained shuffle or repeat action cannot write while live. */
  async runQueueCommand<A>(change: () => Promise<A>): Promise<void> {
    if (this.#snapshot.radio === null && !this.followsSession) await this.capture(change());
  }

  /** False when closing the device already moved playback to another station or the queue. */
  #closeRadio(): boolean {
    const { radio } = this.#snapshot;
    const connection = this.#connection;

    this.#connection = null;

    try {
      connection?.stream.close();
    } catch {
      // A failed device close must still let the controller restore the queue or shut down.
    }

    return this.#snapshot.radio === radio;
  }

  #pauseRadio(radio: RadioState): void {
    if (this.#connection === null || !this.#closeRadio()) return;
    this.#update({ radio: { ...radio, status: "paused" } });
  }

  /**
   * Plays or pauses inside the tap for autoplay rules. Controls that show Play throughout an
   * outage request playback explicitly. Other controls toggle whether the song will resume.
   */
  async togglePlay(options?: { readonly duringOutage: "play" | "toggle" }): Promise<void> {
    this.#listenerActed();
    this.#env.nowPlaying.commanded();
    const waiting = !this.#snapshot.mediaOnline && this.#snapshot.engineStatus === "error";

    await this.#playOrPause(waiting ? (options?.duringOutage ?? "toggle") : "toggle");
  }

  /**
   * A play or pause from the system media controls: the lock screen, Control Center, headphones,
   * CarPlay, or media keys. It plays or pauses whatever plays now, never toggles: a phone's native
   * player plays or pauses itself for these too, so what plays when the command arrives says
   * nothing about what the listener asked for.
   */
  #systemControl(ask: "play" | "pause"): void {
    this.#listenerActed();
    this.#env.nowPlaying.commanded();
    void this.#playOrPause(ask);
    // A song still loading, or still on its way here, plays as the listener chose, before the
    // engine says so.
    this.#notify();
  }

  /**
   * Plays or pauses here as the listener asked, the engine at once. A toggle pauses what is audible
   * and plays anything else, a song with nothing loaded for it included.
   */
  async #playOrPause(ask: "play" | "pause" | "toggle"): Promise<void> {
    const { radio } = this.#snapshot;

    if (radio !== null) {
      if (this.#connection === null) {
        if (ask !== "pause" && this.#env.radio !== undefined) {
          this.#playRadio(radio.stationId, this.#env.radio);
        }
      } else if (ask !== "play") this.#pauseRadio(radio);

      return;
    }

    const entry = this.#currentEntry();

    if (entry === null) {
      // A song here the queue does not hold yet, as a new queue's first while that queue is on its
      // way, plays or pauses as asked.
      const here = this.playingHere();

      if (here === null) {
        // The first queue is still being written; it starts as the listener last chose.
        if (this.#early?.itemId === null) {
          this.#choose(ask === "toggle" ? !this.#chosen : ask === "play");
        }

        return;
      }

      const play = ask === "toggle" ? !here.playing : ask === "play";

      if (play) this.#unlockOutput();
      this.#steer(play, here.positionMs);

      return;
    }

    this.#skipped.clear();

    if (this.#needsSource(entry)) {
      if (!this.#snapshot.mediaOnline && this.#loaded?.entry.itemId === entry.itemId) {
        this.#choose(ask === "toggle" ? !this.#wantPlaying : ask === "play");

        return;
      }

      if (ask === "pause") {
        // Nothing loaded plays: the song loads paused when it loads.
        this.#choose(false);
        this.#enginePause();
        this.#saveResume();

        return;
      }

      this.#unlockOutput();
      this.#choose(true);
      this.#update({ autoplayBlocked: false, error: null });
      await this.#load(entry, this.#startPositionFor(entry), this.#ongoing(entry));

      return;
    }

    const audible = this.#isAudible();
    const play = ask === "toggle" ? !audible : ask === "play";

    this.#choose(play);
    this.#update({ autoplayBlocked: false, error: null });

    if (!play) {
      this.#enginePause();
      this.#saveResume();
    } else if (audible) {
      // A native player that played itself for the system's play: the engine still takes it, so
      // its own intent matches the choice. A load under way plays as chosen once it lands.
      if (!this.#loading) await this.#enginePlay();
    } else {
      await this.#playLoaded(true);
    }
  }

  /** Plays the next entry, wrapping when repeat is all; at the end of the queue it does nothing. */
  async next(): Promise<void> {
    if (this.#snapshot.radio !== null) return;
    this.#listenerActed();
    const queue = this.#queue;
    const at = this.#currentIndex();

    this.#skipped.clear();

    if (queue === null || at === null) return;

    const index = nextIndex(at, queue.entries.length, queue.repeat);
    const entry = index === null ? undefined : queue.entries[index];

    if (entry !== undefined) await this.#jumpTo(entry.itemId, this.#keepsPlaying());
  }

  /** Starts the song again once it played a little, else plays the entry before. */
  async previous(): Promise<void> {
    if (this.#snapshot.radio !== null) return;
    this.#listenerActed();
    const queue = this.#queue;
    const at = this.#currentIndex();

    this.#skipped.clear();

    if (queue === null || at === null) return;

    const index = previousIndex(this.#livePositionMs(), at, queue.entries.length, queue.repeat);
    const entry = queue.entries[index];

    if (index === at || entry === undefined) {
      this.#seek(0);

      return;
    }

    await this.#jumpTo(entry.itemId, this.#keepsPlaying());
  }

  /** Plays the queue entry `itemId`. */
  async jump(itemId: string): Promise<void> {
    if (this.#snapshot.radio !== null) return;
    this.#listenerActed();
    this.#env.nowPlaying.commanded();
    this.#unlockOutput();
    this.#skipped.clear();
    this.#choose(true);
    await this.#jumpTo(itemId, true);
  }

  /** Seeks the engine at once. */
  seek(positionMs: number): void {
    if (this.#snapshot.radio !== null) return;
    this.#listenerActed();
    this.#seek(positionMs);
  }

  #seek(positionMs: number): void {
    const target = Math.max(0, Math.round(positionMs));
    const loaded = this.#loaded;

    if (loaded === null) {
      const itemId = this.#currentEntry()?.itemId ?? this.#arriving()?.itemId ?? null;

      if (itemId !== null) this.#resumeAt = { itemId, positionMs: target };
      this.#stamp(target, false);

      return;
    }

    if (this.#loading) {
      this.#unload("continues");
      void this.#load(loaded.entry, target, loaded.listen);
    } else if (!this.#reloadIfExpired(target)) {
      // A jump is not listening: the engine's report of where it lands counts from there.
      this.#loaded = { ...loaded, listen: { ...loaded.listen, fromMs: target } };
      this.#engine.seek(target);
    }

    this.#setPosition(target);
    this.#update({ seeks: this.#snapshot.seeks + 1 });
    this.#showNowPlaying();
    this.#saveResume();
  }

  /**
   * What this device plays for Connect's reports (ADR 0018): the song loaded here, or a new queue's
   * first song still on its way here once the queue answered, whether it plays, and where. Null
   * while no song is loaded or on its way here, as before the first play or after {@link release}.
   */
  playingHere(): PlayingHere | null {
    const loaded = this.#loaded;

    if (loaded !== null) {
      return {
        trackId: loaded.entry.track.id,
        itemId: loaded.entry.itemId,
        playing: this.#isAudible(),
        positionMs: Math.round(this.#livePositionMs()),
      };
    }

    const arriving = this.#arriving();

    if (arriving === null) return null;

    return {
      ...arriving,
      playing: this.#wantPlaying,
      positionMs: this.#resumeAt?.itemId === arriving.itemId ? this.#resumeAt.positionMs : 0,
    };
  }

  /**
   * What this device reports to Connect it plays: {@link playingHere}, except whether a loaded
   * song plays while a play or pause this player sent its engine is unanswered. Every engine acts
   * on the call at once, as its own `samplePlayback` shows, and says so in an event that comes
   * later: an audio element's a task later, expo-audio's or a Cast receiver's later still. So the
   * engine's answer decides meanwhile, and the report that settles a Connect request describes the
   * device after it applied it (ADR 0018). Everything else, the bar, toggles, the lock screen, and
   * whether a Connect request is a new choice, reads {@link playingHere}, so what the engine does on
   * its own, as expo-audio pausing for a lock-screen press before that press's command arrives,
   * counts only once its event does.
   */
  reportedHere(): PlayingHere | null {
    const here = this.playingHere();

    return here === null || this.#loaded === null ? here : { ...here, playing: this.#playsNow() };
  }

  /**
   * Plays or pauses the song loaded here at `positionMs`, as a Connect request asks (ADR 0018), and
   * answers whether a song was loaded or on its way here to apply it to. A position within a
   * quarter second of where the song is stays, so a request never makes the sound jump for nothing.
   * A song whose source failed loads again from `positionMs` when asked to play. A new queue's
   * first song still on its way here starts as asked.
   */
  steer(playing: boolean, positionMs: number): boolean {
    if (this.#snapshot.radio !== null) return false;

    if (this.playingHere()?.playing !== playing) this.#env.nowPlaying.commanded();

    return this.#steer(playing, positionMs);
  }

  #steer(playing: boolean, positionMs: number): boolean {
    const loaded = this.#loaded;
    const target = Math.max(0, Math.round(positionMs));

    if (loaded === null) return this.#steerArriving(playing, target);

    this.#skipped.clear();
    this.#choose(playing);
    this.#steerLoaded(loaded, target);

    return true;
  }

  /**
   * The core's current queue entry and its song, as far as the queue this device holds tells:
   * unknown before the queue arrives, or while its listing is not whole and lacks it, as while
   * pages load again after a new queue or hold another revision, and hidden once the whole listing
   * leaves it out. A Connect load of a song waits on it to tell a move, which plays that entry,
   * from a song that replaces the queue (ADR 0018).
   */
  queueCurrent(): QueueCurrent {
    const queue = this.#queue;

    if (queue === null) return { kind: "unknown" };

    if (queue.current === null) return { kind: "empty" };
    const entry = this.#entryOf(queue.current);

    if (entry !== null) return { kind: "entry", itemId: entry.itemId, trackId: entry.track.id };

    return queue.complete ? { kind: "hidden" } : { kind: "unknown" };
  }

  /**
   * A choice the listener makes in the group session this player follows starts (ADR 0017): a play
   * or pause, or a song or queued entry played now. Like the controller's own choices, it takes
   * the next number of the system controls' sequence before it acts
   * (`NowPlayingControls.commanded`), so a press the phone made before it applies to nothing (ADR
   * 0018). A skip or a seek carries the choice before it, and the session's follower and the host's
   * move at a song's end are no one's choice, so they never call this.
   */
  sessionChoice(): void {
    this.#env.nowPlaying.commanded();
  }

  /**
   * The playback the loaded song streams under and its start's first, which a device's reports
   * name (`device-reports.ts`); null with no song loaded, or one played from this device.
   */
  loadedPlayback(): LoadedPlayback | null {
    const target = this.#reportTarget();

    return target === null ? null : { playbackId: target.playbackId, startId: target.startId };
  }

  get sessionId(): string | undefined {
    return this.#session?.sessionId;
  }

  /**
   * Whether this player follows a group session (ADR 0017). The session, not Connect, controls such
   * a device (D35), so Connect's device side takes no request while it does.
   */
  get followsSession(): boolean {
    return this.#session !== null;
  }

  /**
   * Plays the core's current queue entry here from `positionMs`, playing or paused, when it holds
   * `trackId`, as when Connect moves playback onto this device (ADR 0018); the queue stays as it
   * is. Answers false, changing nothing, when the current entry holds another song or none.
   */
  playCurrentAt(trackId: string, positionMs: number, playing: boolean): boolean {
    if (this.#snapshot.radio !== null) return false;
    const entry = this.#entryOf(this.#queue?.current ?? null);

    if (entry === null || entry.track.id !== trackId) return false;

    this.#env.nowPlaying.commanded();
    this.#skipped.clear();
    this.#early = null;
    this.#pendingJump = null;
    this.#choose(playing);
    this.#resumeAt = null;
    this.#update({ current: entry.itemId, error: null, autoplayBlocked: false });
    void this.#load(entry, Math.max(0, Math.round(positionMs)));

    return true;
  }

  /**
   * Stops playing here and lets go of the song, as when Connect moves playback to another device,
   * or another of the listener's devices plays while this one is paused (ADR 0018). The queue
   * stays, and this device keeps its place in the song, paused, as after a stop. A player that
   * follows a group session keeps the session's song: the session decides what plays here.
   */
  release(): void {
    if (this.#session !== null) return;

    if (this.#snapshot.radio !== null) {
      this.#pauseRadio(this.#snapshot.radio);

      return;
    }

    this.#releaseSong("stopped");
  }

  #releaseSong(end: "stopped" | "continues"): void {
    this.#env.nowPlaying.commanded();
    this.#handOffs += 1;
    this.#choose(false);
    const here = this.playingHere();

    this.#early = null;

    if (here === null) return;

    this.#saveResume();

    if (end === "continues" && this.#loaded !== null) {
      const { entry, listen } = this.#loaded;

      this.#suspended = { entry, listen, stoppedAt: this.#env.now() };
      this.#closeWait();
    }

    this.#unload(end);
    this.#resumeAt = { itemId: here.itemId, positionMs: here.positionMs };
    this.#stamp(here.positionMs, false);
    this.#update({ engineStatus: "idle", error: null, autoplayBlocked: false });
    this.#showNowPlaying();
  }

  /**
   * Gives the entry loaded here, `fromItemId`, the id `toItemId` the core now holds it under, as
   * when a phone's own queue goes back to the core as a new one. The song stays where it is,
   * playing or paused, when the queue that names `toItemId` arrives, instead of loading again from
   * the start; an entry that turns out to hold another song loads that song, as any wrong guess.
   */
  adoptEntry(fromItemId: string, toItemId: string): void {
    const loaded = this.#loaded;

    if (loaded?.entry.itemId !== fromItemId) return;
    this.#loaded = { ...loaded, entry: { ...loaded.entry, itemId: toItemId } };

    if (this.#snapshot.current === fromItemId) this.#update({ current: toItemId });
  }

  /** Pause the current load at its deadline even if Connect can no longer reach this device. */
  pauseForSleep(): void {
    if (this.#snapshot.radio !== null) {
      this.#pauseRadio(this.#snapshot.radio);

      return;
    }

    const here = this.reportedHere();

    if (here === null || (!here.playing && !this.#wantPlaying)) return;
    this.steer(false, here.positionMs);
    this.#sleepPause = this.#generation;
  }

  /** A temporary gain on the chosen volume, never persisted as a setting. */
  setSleepGain(gain: number): void {
    if (gain === this.#sleepGain) return;
    this.#sleepGain = gain;
    this.#applyVolume(this.#snapshot.volume);
  }

  #applyVolume(volume: number): void {
    this.#engine.setVolume(volume * this.#sleepGain);
    this.#connection?.stream.setVolume(volume * this.#sleepGain);
  }

  /** Stop gapless playback from crossing a sleeping listener's boundary. */
  setSleepEnd(end: SleepEnd | null): void {
    this.#sleepEnd = this.#snapshot.radio === null ? end : null;
    this.#dropStalePreload();
  }

  /** Time left in the final song, or null while another song from the album follows. */
  sleepRemaining(): number | null {
    const end = this.#sleepEnd;
    const entry = this.#loaded?.entry;

    if (end === null || entry === undefined || this.#loading) return null;
    const { target } = end;

    if (
      target.mode === "song"
        ? target.itemKey !== entry.itemId
        : target.albumId !== entry.track.albumId
    ) {
      this.#sleepEnd = null;
      void end
        .finish(entry.itemId)
        .catch((error) => this.#update({ error: this.#env.describe(error) }));

      return null;
    }

    return this.#holdsEnd() ? Math.max(0, entry.track.durationMs - this.positionMs()) : null;
  }

  #holdsEnd(): boolean {
    const target = this.#sleepEnd?.target;
    const entry = this.#loaded?.entry;

    if (target === undefined || entry === undefined) return false;

    if (target.mode === "song") return target.itemKey === entry.itemId;

    if (entry.track.albumId !== target.albumId) return false;
    const queue = this.#queue;
    const index = queue?.entries.findIndex((row) => row.itemId === entry.itemId) ?? -1;
    const next = index < 0 ? undefined : queue?.entries[index + 1];

    return next?.track.albumId !== target.albumId || next.autoplay || queue?.repeat === "one";
  }

  /**
   * Sets the volume here at once and saves it on this device, or sets the Cast receiver's while
   * the queue plays through one, which this device does not keep.
   */
  setVolume(volume: number): void {
    const value = Math.min(1, Math.max(0, volume));

    this.#applyVolume(value);
    this.#update({ volume: value });

    if (this.#receiver !== null) return;
    this.#localVolume = value;
    this.#env.saveVolume(value);
  }

  /**
   * Takes the song back from a receiver another sender's media took over (ADR 0018): nobody hears
   * it anywhere now, so it comes back here paused, at the place the receiver last played it.
   */
  castTaken(): void {
    if (this.#receiver === null) return;
    this.#choose(false);
    this.castTo(null);
  }

  /**
   * Plays through `receiver` from now on, or through this device's own engine again for null, as
   * a Cast session starts or ends (ADR 0018). The song loaded here moves to the new output at the
   * place it reached, playing or paused as it was, and counts as the same play; the queue and
   * Connect's requests stay as they were. Whatever the old output says from then on, about the song
   * it held, changes nothing.
   */
  castTo(receiver: Receiver | null): void {
    if (this.#snapshot.radio !== null || receiver === this.#receiver) return;

    const loaded = this.#loaded;
    const positionMs = Math.round(this.#livePositionMs());

    this.#receiver = receiver;
    this.#unwatchVolume();
    this.#unwatchVolume =
      receiver === null
        ? () => {}
        : receiver.engine.watchVolume((volume) => {
            if (this.#sleepGain === 1) this.#update({ volume });
          });
    this.#generation += 1;
    this.#loading = false;
    this.#installEngine(this.#wantedEngine());
    this.#update({ cast: receiver === null ? null : { receiver: receiver.name } });

    if (loaded === null) {
      this.#stamp(positionMs, false);

      return;
    }

    this.#loaded = null;
    void this.#load(loaded.entry, positionMs, loaded.listen);
  }

  /** Saves the quality setting. It applies from the next song so the current one never skips. */
  setQuality(quality: StreamQuality): void {
    if (quality === this.#snapshot.quality) return;
    this.#env.saveQuality(quality);
    this.#takeQuality(quality);
  }

  /**
   * Loads the current song again from where it was after a failure, as the media health check
   * does once the server answers again. A song that still fails shows its error.
   */
  retry(): void {
    if (this.#snapshot.engineStatus !== "error") return;
    this.#skipped.clear();
    this.#stopHealthProbe();
    this.#update({
      mediaOnline: true,
      resumeAfterOutage: false,
      engineStatus: "idle",
      error: null,
    });
    void this.#loadCurrent();
  }

  /**
   * Awaits a core call. A failure becomes the player `error` instead of a rejection, so UI
   * handlers can fire and forget.
   */
  async capture(call: Promise<unknown>): Promise<void> {
    await this.attempt(call);
  }

  /**
   * Like {@link capture}, for callers that act on the outcome: resolves `true` once the call
   * landed, or `false` after a failure, which still becomes the player `error`.
   */
  async attempt(call: Promise<unknown>): Promise<boolean> {
    try {
      await call;

      return true;
    } catch (error) {
      this.#update({ error: this.#env.describe(error) });

      return false;
    }
  }

  #takeQuality(quality: StreamQuality): void {
    this.#update({ quality });
    this.#dropPreload();
  }

  /** Follows the core's entry: a move made elsewhere loads it, playing if this device played. */
  #follow(current: string | null): void {
    if (current === null) {
      this.#wantPlaying = false;
      this.#unload("stopped");
      this.#update({ current: null, engineStatus: "idle", error: null, autoplayBlocked: false });

      return;
    }

    this.#update({ current });
    const entry = this.#currentEntry();

    if (entry === null) return;

    if (this.#loaded?.entry.itemId === entry.itemId) {
      this.#refreshLoaded();

      return;
    }

    // A paused Connect load can arrive before its write answers. Only the answer can start
    // an idle player, since a subscription can also carry another device's edit.
    if (this.#early?.itemId === null && this.#early.pausedFor(entry.track.id)) {
      this.#wantPlaying = false;
    }

    // A device that holds a song, paused included, takes the new entry, so Connect still finds it
    // playing the queue and a remote's play reaches it (ADR 0018).
    if (this.#wantPlaying || this.#loaded !== null) {
      // From the start, unless this device holds a place in it, as in the song that stopped when
      // the media server went away.
      void this.#load(entry, this.#resumePositionFor(entry));

      return;
    }

    // Shows where this device left the song, paused, until it plays, and any other from its start.
    this.#stamp(this.#resumeAt?.itemId === entry.itemId ? this.#resumeAt.positionMs : 0, false);
  }

  /**
   * Follows a group session's queue (ADR 0017). The engine may have moved on to the preloaded entry
   * by itself, which the session has not moved to yet: that stands while the session's entry is
   * still the one it moved on from, and the session confirms it once its entry is the preloaded
   * one. The session moving anywhere else ends it, and the player loads the session's entry where
   * the session's clock stands.
   */
  #syncSession(queue: QueueState): void {
    const ahead = this.#pendingJump;

    if (ahead !== null && queue.current !== this.#aheadOf) {
      this.#pendingJump = null;
      this.#aheadOf = null;
    }

    if (this.#pendingJump === null) this.#followSessionEntry(queue.current);
    else this.#refreshLoaded();

    this.#dropStalePreload();
    this.#showNowPlaying();
  }

  /**
   * Plays the session's entry `current`: loads it where the session's clock stands, playing or
   * paused as the session is, unless the engine already plays it. Unlike the listener's own queue,
   * a paused session's entry loads too, so a play reaches every member at once. An entry this
   * person may not play has no song, and nothing plays.
   */
  #followSessionEntry(current: string | null): void {
    const session = this.#session;

    if (session === null) return;

    this.#update({ current });
    const entry = this.#currentEntry();

    // The song started from goes on while the session's first song's details load.
    if (entry === null && this.#adopting) return;

    if (current === null || entry === null) {
      if (this.#loaded !== null) this.#unload("stopped");
      this.#wantPlaying = false;
      this.#update({ engineStatus: "idle", error: null, autoplayBlocked: false });

      return;
    }

    const adopted = this.#adopting ? this.#loaded : null;

    this.#adopting = false;

    if (adopted !== null && adopted.entry.track.id === entry.track.id) {
      const { listen } = adopted;
      const began = listen.began === null ? null : { ...listen.began, session: true };

      this.#loaded = { ...adopted, entry, listen: { ...listen, began } };

      if (this.#adoptionEnd !== null) this.#endListen("finished");
      else this.#keepListens();
      this.#update({ ready: { itemId: entry.itemId, load: this.#generation } });

      return;
    }

    if (this.#loaded?.entry.itemId === entry.itemId) {
      // A load on its way plays or pauses as the session does once it lands.
      if (this.#loading) {
        this.#wantPlaying = session.startAt(entry.itemId).playing;

        if (this.#wantPlaying) void this.#playLoaded();
      }

      this.#refreshLoaded();

      return;
    }

    const start = session.startAt(entry.itemId);

    this.#wantPlaying = start.playing;
    void this.#load(entry, start.positionMs);
  }

  /** Whether the engine holds `itemId`, or moved on from it by itself in a session. */
  #holds(itemId: string): boolean {
    return this.#loaded?.entry.itemId === itemId || this.#movedOnFrom(itemId);
  }

  /** Whether, in a session, the engine moved on from `itemId` to the preloaded entry by itself. */
  #movedOnFrom(itemId: string): boolean {
    return this.#aheadOf === itemId && this.#pendingJump !== null;
  }

  /**
   * Where the engine stands in `itemId`: its position while it plays `itemId`, the end of `itemId`
   * once it moved on from it by itself, else where a load of it starts, or 0.
   */
  #positionIn(itemId: string): number {
    if (this.#movedOnFrom(itemId)) return this.#entryOf(itemId)?.track.durationMs ?? 0;

    if (this.#loaded?.entry.itemId !== itemId) return 0;

    return this.#loading ? this.#livePositionMs() : this.#engine.samplePlayback().positionMs;
  }

  /** Whether the engine plays, or is starting to, while it holds `itemId`. */
  #plays(itemId: string): boolean {
    if (!this.#holds(itemId)) return false;

    return this.#loading ? this.#wantPlaying : this.#engine.samplePlayback().playing;
  }

  /**
   * Seeks the engine in `itemId` for a session's follower. Once the engine moved on from `itemId` by
   * itself, a seek back into it loads it again there, as the session never moved on; a seek to its
   * end leaves the engine where it is. An entry not loaded loads at `positionMs`.
   */
  #seekIn(itemId: string, positionMs: number): void {
    const entry = this.#entryOf(itemId);
    const target = Math.max(0, Math.round(positionMs));

    if (this.#movedOnFrom(itemId)) {
      if (entry === null || target >= entry.track.durationMs - END_SLACK_MS) return;

      this.#pendingJump = null;
      this.#aheadOf = null;
      this.#update({ current: itemId });
      void this.#load(entry, target);

      return;
    }

    if (this.#loaded?.entry.itemId !== itemId) {
      if (entry !== null && this.#session !== null) void this.#load(entry, target);

      return;
    }

    this.#seek(target);
    this.#tellFollowers(itemId, "seeked");
  }

  /**
   * Plays the engine in `itemId` for a session's follower; rejects when the platform refused to
   * start without a tap, as the follower expects.
   */
  async #playIn(itemId: string): Promise<void> {
    if (!this.#holds(itemId)) return;

    this.#wantPlaying = true;
    this.#update({ autoplayBlocked: false });
    await this.#playLoaded();

    if (this.#snapshot.autoplayBlocked) throw new Error(AUTOPLAY_BLOCKED_MESSAGE);
  }

  /** Pauses the engine in `itemId` for a session's follower. */
  #pauseIn(itemId: string): void {
    if (!this.#holds(itemId)) return;

    this.#wantPlaying = false;

    if (!this.#loading) this.#enginePause();
  }

  /** Plays at `rate` from now on, in this engine and the next one it switches to. */
  #setRate(rate: number): void {
    this.#rate = rate;
    this.#engine.setPlaybackRate?.(rate);
  }

  /** Hands `event` to the session followers of `itemId`. */
  #tellFollowers(itemId: string, event: FollowerPlayerEvent): void {
    for (const follower of this.#followers) {
      if (follower.itemId === itemId) follower.listener(event);
    }
  }

  /** Loads the entry this player moved to once the queue that holds it arrives. */
  #loadPending(): void {
    const entry = this.#currentEntry();

    if (entry === null) return;

    if (this.#loaded?.entry.itemId === entry.itemId) {
      this.#refreshLoaded();

      return;
    }

    if (this.#loaded === null && this.#wantPlaying) {
      void this.#load(entry, this.#resumePositionFor(entry));
    }
  }

  /**
   * Keeps the loaded entry's song details current, such as a like, without reloading it. An entry
   * that holds another song than the one loaded for it loads that song: the guess a new queue's
   * first song starts from (`#startEarly`) was wrong, as when the core skipped a missing file.
   */
  #refreshLoaded(): void {
    const loaded = this.#loaded;
    const entry = loaded === null ? null : this.#entryOf(loaded.entry.itemId);

    if (loaded === null || entry === null) return;

    if (entry.track.id === loaded.entry.track.id) this.#loaded = { ...loaded, entry };
    else void this.#load(entry, 0);
  }

  /** The subscription can deliver any number of earlier moves before this write answers. */
  async #writeJump(pending: PendingJump): Promise<void> {
    const shared = this.#queue?.revision !== undefined;

    if (shared) pending.confirmAt = "writing";

    const revision = await this.#commands.jump(
      pending.itemId,
      shared ? { withRevision: true } : undefined,
    );

    if (this.#pendingJump !== pending || !shared) return;

    pending.confirmAt = revision ?? undefined;

    if (this.#queue !== null) this.sync(this.#queue);
  }

  /** Moves to `itemId` here at once and tells the core, which confirms it with the next sync. */
  async #jumpTo(itemId: string, play: boolean): Promise<void> {
    const pending = this.#moveTo(itemId, play);

    try {
      await this.#writeJump(pending);
    } catch (error) {
      // A later move replaced this one, so this failure no longer describes what plays here.
      if (this.#latestMove !== pending) return;
      this.#pendingJump = null;

      if (this.#queue !== null) this.sync(this.#queue);
      this.#update({ error: this.#env.describe(error) });
    }
  }

  /**
   * Moves to `itemId` here at once, from `startMs` into it. Returns the pending move, which the
   * core's sync confirms. `early` is the song started ahead for a new queue whose first entry
   * `itemId` is.
   */
  #moveTo(
    itemId: string,
    play: boolean,
    early: EarlyStart | null = null,
    startMs = 0,
  ): PendingJump {
    const pending = this.#sendMove(itemId);

    this.#wantPlaying = play;
    // Every load of `itemId` below, or by `sync` once its queue arrives, starts here.
    this.#resumeAt = startMs > 0 ? { itemId, positionMs: startMs } : null;
    this.#update({ current: itemId, error: null });
    const entry = this.#entryOf(itemId);
    const loaded = this.#loaded;

    if (entry === null) {
      // The queue that holds it has not arrived yet; `sync` loads it once it does, unless the
      // song started ahead gets there first.
      this.#unload("skipped");

      if (early !== null) void this.#loadEarly(itemId, early);
    } else if (loaded?.entry.itemId !== itemId || play) {
      void this.#load(entry, this.#resumePositionFor(entry));
    } else {
      // Loaded already, as when a new queue arrived and loaded its first song before its write
      // answered: the song stays loaded, and moves to `startMs` and pauses as this move asks.
      this.#steerLoaded(loaded, this.#resumePositionFor(entry));
    }

    return pending;
  }

  /**
   * Asks for `trackId`'s details and then its ticket, while the core writes the queue that opens
   * on it. `music.play.start` does not need the queue, so the song can play as soon as both answer.
   */
  #startEarly(trackId: string, pausedFor: EarlyStart["pausedFor"]): EarlyStart {
    const handOffs = this.#handOffs;

    const started = this.#commands.track(trackId).then(
      async (track) => {
        if (handOffs !== this.#handOffs) return null;

        return {
          track,
          source: await this.#sources.resolve(
            track,
            this.#profileFor(track, this.#wantedEngine()),
            this.#reach(),
          ),
        };
      },
      () => null,
    );

    return { trackId, pausedFor, itemId: null, started, askedAt: this.#env.monotonicNow() };
  }

  /**
   * Loads the new queue's first entry `itemId` with the song started ahead, once it answers,
   * unless the listener moved on or the queue that holds it arrived and loaded it meanwhile.
   *
   * The core opens a new queue on the song at the index asked for unless it can't play that song
   * (its file went missing), and then on the next one it can. A stream's ticket shows the server
   * plays the guessed song, so the entry holds it. A copy on this device shows nothing of the
   * kind, so a song started from one waits for the queue to name the entry's song.
   */
  async #loadEarly(itemId: string, early: EarlyStart): Promise<void> {
    const started = await early.started;

    if (
      started === null ||
      Result.isFailure(started.source) ||
      started.source.success.origin !== "stream" ||
      this.#early !== early ||
      this.#snapshot.current !== itemId ||
      this.#loaded !== null
    ) {
      return;
    }

    const entry: QueueEntry = { itemId, autoplay: false, track: started.track };

    await this.#load(entry, this.#resumePositionFor(entry));
  }

  /**
   * The source started ahead for the new queue's first entry, taken once by that entry's load,
   * its refusal included. Null when it was started for another entry, the entry holds another song
   * than the one guessed, its details failed, it is in another profile than `profile`, or it is
   * due for renewal: the load then asks for a source itself.
   */
  async #takeEarly(entry: QueueEntry, profile: MusicStreamProfile): Promise<Requested | null> {
    const early = this.#early;

    if (early === null || early.itemId !== entry.itemId) return null;
    this.#early = null;

    if (early.trackId !== entry.track.id) return null;
    const started = await early.started;

    if (started === null) return null;
    const { source } = started;

    if (Result.isFailure(source)) return source;

    return source.success.profile === profile && !this.#isExpired(source.success.renewAt)
      ? source
      : null;
  }

  /** Records a move to `itemId` made here, which the core has not confirmed yet. */
  #sendMove(itemId: string): PendingJump {
    const move: PendingJump = { itemId, sentAt: this.#env.now() };

    this.#pendingJump = move;
    this.#latestMove = move;

    return move;
  }

  #keepsPlaying(): boolean {
    return this.#wantPlaying || this.#isAudible();
  }

  /**
   * The entry this player is on while its song, a new queue's first, is still on its way here: the
   * queue answered, and the song started ahead has not loaded yet (`#loadEarly`). Connect counts it
   * as the song here, so a request that names it waits for it instead of missing it.
   */
  #arriving(): { readonly itemId: string; readonly trackId: string } | null {
    const early = this.#early;

    if (this.#loaded !== null || early === null || early.itemId !== this.#snapshot.current) {
      return null;
    }

    return early.itemId === null ? null : { itemId: early.itemId, trackId: early.trackId };
  }

  #steerArriving(playing: boolean, target: number): boolean {
    const arriving = this.#arriving();

    if (arriving === null) return false;

    this.#skipped.clear();
    this.#choose(playing);
    const entry = this.#entryOf(arriving.itemId);

    if (playing && entry !== null) {
      this.#update({ autoplayBlocked: false, error: null });
      void this.#load(entry, target);
    } else {
      this.#resumeAt = { itemId: arriving.itemId, positionMs: target };
      this.#stamp(target, false);
    }

    return true;
  }

  /**
   * Moves the song loaded here to `target` unless it is within a quarter second of it, then plays
   * or pauses it as `#wantPlaying` says, even when it already plays or is paused, so the engine ends
   * doing and meaning what the controller means to. A song whose source failed loads again from
   * `target` when it is to play.
   */
  #steerLoaded(loaded: LoadedEntry, target: number): void {
    const playing = this.#wantPlaying;

    if (this.#needsSource(loaded.entry)) {
      if (playing) {
        this.#update({ autoplayBlocked: false, error: null });
        void this.#load(loaded.entry, target, loaded.listen);
      } else this.#stamp(target, false);

      return;
    }

    if (Math.abs(this.#livePositionMs() - target) > STEER_TOLERANCE_MS) this.#seek(target);

    // A load under way plays nothing yet. It plays or pauses as `#wantPlaying` says once its source
    // lands.
    const audible = !this.#loading && this.#isAudible();

    // A Connect pause can arrive after the same load has already paused at its deadline.
    if (!playing && this.#sleepPause === this.#generation && !this.#playsNow()) return;

    if (playing && !audible) {
      this.#update({ autoplayBlocked: false, error: null });
      void this.#playLoaded();
    } else if (this.#loading) {
      return;
    } else if (playing) {
      void this.#enginePlay();
    } else if (audible) {
      this.#enginePause();
      this.#saveResume();
    } else if (this.#snapshot.engineStatus === "paused") {
      this.#enginePause();
    }
  }

  /**
   * Plays the loaded start once the listener, a session, or Connect set `#wantPlaying`. A start not
   * heard yet counts its startup from here. A resume of a start that played is no wait, since a
   * stall begins only when the engine waits for data. A ticket that came due is renewed first. A
   * load under way plays the start once its source lands.
   *
   * @param fromTap - The listener's own press, which reaches the engine at once even while a load
   *   is under way. Safari lets an element start on its own only after a tap started it, so the
   *   press plays the element that still holds the song before, as it always did, and primes any
   *   element that holds nothing, which the load may fill.
   */
  #playLoaded(fromTap = false): Promise<void> {
    const loaded = this.#loaded;

    if (loaded !== null && loaded.listen.began === null) {
      this.#waitToHear(loaded.entry, loaded.listen);
    }

    if (this.#loading) {
      if (!fromTap) return Promise.resolve();
      this.#engine.unlock?.();
    } else if (this.#reloadIfExpired(this.#livePositionMs())) {
      return Promise.resolve();
    }

    return this.#enginePlay();
  }

  #choose(playing: boolean): void {
    this.#chosen = playing;
    this.#wantPlaying = playing;

    if (!this.#snapshot.mediaOnline) this.#update({ resumeAfterOutage: playing });
  }

  #entryOf(itemId: string | null): QueueEntry | null {
    if (itemId === null) return null;

    return this.#queue?.entries.find((entry) => entry.itemId === itemId) ?? null;
  }

  #currentEntry(): QueueEntry | null {
    return this.#entryOf(this.#snapshot.current);
  }

  #currentIndex(): number | null {
    const current = this.#snapshot.current;
    const index = this.#queue?.entries.findIndex((entry) => entry.itemId === current) ?? -1;

    return index === -1 ? null : index;
  }

  #resumePositionFor(entry: QueueEntry): number {
    const resume = this.#resumeAt;

    this.#resumeAt = null;

    return resume?.itemId === entry.itemId ? resume.positionMs : 0;
  }

  /**
   * Where `entry` starts when it loads: where the player holds it, else where this device left it,
   * or in a group session where the session's clock stands.
   */
  #startPositionFor(entry: QueueEntry): number {
    if (this.#session !== null) return this.#session.startAt(entry.itemId).positionMs;

    return this.#loaded?.entry.itemId === entry.itemId
      ? this.#livePositionMs()
      : this.#resumePositionFor(entry);
  }

  /**
   * Whether `entry` has nothing to play here: another entry is loaded, or its ticket failed or
   * never came, as while the media server was away, and no load is under way.
   */
  #needsSource(entry: QueueEntry): boolean {
    const loaded = this.#loaded;

    return (
      loaded === null ||
      loaded.entry.itemId !== entry.itemId ||
      (loaded.url === null && !this.#loading)
    );
  }

  /** Loads the current entry from where the player holds it. */
  async #loadCurrent(): Promise<void> {
    const entry = this.#currentEntry();

    if (entry !== null)
      await this.#load(entry, this.#startPositionFor(entry), this.#ongoing(entry));
  }

  /**
   * The start a new load of `entry` goes on with: the loaded one while `entry` is loaded with the
   * same song, as when its source failed and it loads again where it was; else a new start.
   */
  #ongoing(entry: QueueEntry): Listen | undefined {
    const loaded = this.#loaded ?? this.#suspended;

    return loaded?.entry.itemId === entry.itemId && loaded.entry.track.id === entry.track.id
      ? loaded.listen
      : undefined;
  }

  #saveResume(): void {
    const loaded = this.#loaded;

    // A session's song is the session's place, not the listener's.
    if (loaded === null || this.#session !== null) return;

    this.#env.resume.save({
      itemId: loaded.entry.itemId,
      positionMs: Math.round(this.#livePositionMs()),
    });
  }

  /**
   * Runs synchronously at the start of the tap handlers that start playback here, before any
   * await: it switches to the engine that will play and primes its audio element, so the `play()`
   * that follows the core's answer is allowed on iOS Safari. Output already playing needs nothing.
   */
  #unlockOutput(): void {
    if (this.#isAudible()) return;
    this.#useEngine(this.#wantedEngine());
    this.#engine.unlock?.();
  }

  #listenerActed(): void {
    for (const callback of this.#listenerActions) callback();
  }

  #update(patch: Partial<ControllerSnapshot>): void {
    const current = this.#snapshot;
    const next = { ...current, ...patch };

    if (next.radio !== null) next.error = null;

    const unchanged =
      next.radio === current.radio &&
      next.engineStatus === current.engineStatus &&
      next.error === current.error &&
      next.mediaOnline === current.mediaOnline &&
      next.resumeAfterOutage === current.resumeAfterOutage &&
      next.quality === current.quality &&
      next.autoplayBlocked === current.autoplayBlocked &&
      next.engine === current.engine &&
      next.volume === current.volume &&
      next.current === current.current &&
      next.seeks === current.seeks &&
      next.ready?.itemId === current.ready?.itemId &&
      next.ready?.load === current.ready?.load &&
      next.cast === current.cast;

    if (unchanged) return;
    this.#snapshot = next;
    this.#notify();
  }

  #notify(): void {
    for (const listener of this.#listeners) listener();
  }

  #livePositionMs(): number {
    return livePosition(
      this.#sample,
      this.#env.monotonicNow(),
      this.#loaded?.entry.track.durationMs ?? 0,
    );
  }

  #stamp(positionMs: number, playing: boolean): void {
    this.#sample = { positionMs, updatedAt: this.#env.monotonicNow(), playing };

    for (const listener of this.#positionListeners) listener();
  }

  #setPosition(positionMs: number): void {
    this.#stamp(positionMs, this.#sample.playing);
  }

  #setMoving(playing: boolean): void {
    this.#stamp(this.#livePositionMs(), playing);
  }

  #isAudible(): boolean {
    const status = this.#snapshot.engineStatus;

    if (this.#snapshot.autoplayBlocked) return false;

    if (status === "loading") return this.#wantPlaying;

    return status === "playing" || status === "buffering";
  }

  /** Whether the loaded song plays, as {@link reportedHere} reports it. */
  #playsNow(): boolean {
    const status = this.#snapshot.engineStatus;
    const settled = status === "playing" || status === "buffering" || status === "paused";

    if (!this.#unanswered || this.#snapshot.autoplayBlocked || !settled) return this.#isAudible();

    return this.#engine.samplePlayback().playing;
  }

  #enginePlay(): Promise<void> {
    this.#sleepPause = null;

    return this.#answered(() => this.#engine.play());
  }

  #enginePause(): void {
    this.#answered(() => {
      this.#engine.pause();
    });
  }

  /**
   * Runs an engine play or pause with `#unanswered` raised, and puts it back as it was when the
   * call changed nothing, unless an event answered or another call ran meanwhile, as listeners
   * of an event the engine sends at once can.
   */
  #answered<A>(call: () => A): A {
    const before = this.#engine.samplePlayback().playing;
    const raised = this.#unanswered;

    this.#setUnanswered(true);
    const version = this.#unansweredVersion;

    try {
      return call();
    } finally {
      if (this.#unansweredVersion === version && this.#engine.samplePlayback().playing === before) {
        this.#setUnanswered(raised);
      }
    }
  }

  #setUnanswered(unanswered: boolean): void {
    this.#unanswered = unanswered;
    this.#unansweredVersion += 1;
  }

  #localEngineFor(quality: StreamQuality): LocalEngineKind {
    return this.#gapless ? chooseEngine(quality, this.#engines.mse, this.#mseFailed) : "html";
  }

  #engineFor(quality: StreamQuality): EngineKind {
    return this.#receiver === null ? this.#localEngineFor(quality) : "cast";
  }

  #wantedEngine(): EngineKind {
    return this.#engineFor(this.#snapshot.quality);
  }

  #useEngine(kind: EngineKind): void {
    if (kind !== this.#snapshot.engine) this.#installEngine(kind);
  }

  /** Makes the engine of `kind` the one that plays: the receiver's, or a new one of this device. */
  #installEngine(kind: EngineKind): void {
    this.#setUnanswered(false);
    this.#engine.unload();
    const listening = this.#unsubscribeEngine !== null;
    this.#unsubscribeEngine?.();
    const receiver = this.#receiver;

    this.#engine =
      receiver !== null && kind === "cast"
        ? receiver.engine
        : this.#engines.create(
            kind === "cast" ? this.#localEngineFor(this.#snapshot.quality) : kind,
          );
    this.#unsubscribeEngine = listening ? this.#engine.subscribe(this.#onEngineEvent) : null;

    // A receiver keeps the volume it has, which the controls then show; this device's own engine
    // plays at this device's.
    if (receiver !== null && kind === "cast") {
      this.#update({ volume: receiver.engine.volume() });
    } else {
      this.#engine.setVolume(this.#localVolume * this.#sleepGain);
      this.#update({ volume: this.#localVolume });
    }

    this.#engine.setPlaybackRate?.(this.#rate);
    this.#preloaded = null;
    this.#update({ engine: kind });
  }

  /**
   * Lets go of the loaded entry and its source. `end` is how its start ends in the listening log,
   * or `continues` when a load of the same start follows at once.
   */
  #unload(end: ListenEnd | "continues", positionMs = 0): void {
    if (end !== "continues") this.#endListen(end);
    this.#generation += 1;
    this.#loading = false;
    this.#setUnanswered(false);
    this.#engine.unload();
    this.#loaded = null;
    this.#preloaded = null;
    this.#preloading = null;
    this.#stamp(positionMs, false);
    this.#update({ ready: null });
  }

  /** Drops the preload here and in the engine. */
  #dropPreload(): void {
    this.#engine.preload(null);
    this.#preloaded = null;
  }

  /**
   * The preloaded source when it is `entry`'s and its ticket still holds; the engine then plays it
   * from its preload. Any other preload stays only while it still follows `entry`, as through a
   * reload of the same song, and is otherwise dropped here and in the engine, which keeps a
   * preload across loads until told otherwise. Runs once `entry` is the loaded one.
   */
  #takePreload(entry: QueueEntry): ResolvedSource | null {
    const preloaded = this.#preloaded;

    if (preloaded?.entry.itemId !== entry.itemId) {
      this.#dropStalePreload();

      return null;
    }

    this.#preloaded = null;

    if (!this.#isExpired(preloaded.renewAt)) return preloaded;
    this.#engine.preload(null);

    return null;
  }

  #isExpired(renewAt: number | null): boolean {
    return renewAt !== null && this.#env.now() >= renewAt;
  }

  #reloadIfExpired(positionMs: number): boolean {
    const loaded = this.#loaded;

    if (loaded === null || !this.#isExpired(loaded.renewAt)) return false;
    void this.#load(loaded.entry, positionMs, loaded.listen, "due");

    return true;
  }

  /**
   * Loads `entry` from `startMs` and plays or pauses it as `#wantPlaying` says once its source is in.
   *
   * @param listen - The start the load goes on with, as for a fresh ticket or a move to a receiver.
   *   Without one the load begins a new start, and the start loaded before it ends as skipped.
   * @param renewal - Why the load asks for a fresh ticket for the start it goes on with, which its
   *   report says along with whether one came.
   */
  async #load(
    entry: QueueEntry,
    startMs: number,
    listen?: Listen,
    renewal?: RenewalTrigger,
  ): Promise<void> {
    if (listen === undefined) this.#endListen("skipped");
    this.#suspended = null;
    // The playback a load of the same start goes on from: what it reports when no ticket comes.
    const before = listen === undefined ? null : this.#reportTarget();

    if (renewal !== undefined && before !== null) {
      this.#renewal = { trigger: renewal, target: before };
    }

    const renewing = this.#renewal;

    this.#waitToHear(entry, listen ?? NEW_LISTEN, before);
    this.#generation += 1;
    this.#loading = true;
    const generation = this.#generation;
    const { track } = entry;

    try {
      this.#loaded = {
        entry,
        profile: null,
        url: null,
        renewAt: null,
        playbackId: null,
        origin: null,
        listen: { ...(listen ?? NEW_LISTEN), fromMs: startMs },
      };
      this.#stamp(startMs, false);
      // While the media server is away only a copy on this device plays: the song waits for the
      // server otherwise.
      const reach = this.#reach();
      const engine = this.#wantedEngine();
      this.#setUnanswered(false);
      this.#update({ engineStatus: "loading", error: null, autoplayBlocked: false, ready: null });
      // A switch drops the preload with the engine that held it.
      this.#useEngine(engine);

      const profile = this.#profileFor(track, engine);
      const preloaded = this.#takePreload(entry);
      const ahead = preloaded === null ? await this.#takeEarly(entry, profile) : null;

      if (generation !== this.#generation) return;

      const requested: Requested =
        preloaded === null
          ? (ahead ?? (await this.#sources.resolve(track, profile, reach)))
          : Result.succeed(preloaded);

      // A ticket that answers after the listener moved on, a failure included, is not this song's.
      if (generation !== this.#generation) return;

      if (
        reach === "device" &&
        (Result.isFailure(requested) || requested.success.origin !== "local")
      ) {
        // A copy that played meanwhile stops, so it does not play under this song's name.
        this.#engine.unload();
        this.#stamp(startMs, false);
        this.#update({ engineStatus: "error", error: MEDIA_OFFLINE_MESSAGE });

        // A skip already under way goes on to the next song with a copy; a song the listener
        // asked for waits for the server.
        if (this.#skipped.size > 0) this.#skipUnreachable(entry);

        return;
      }

      if (Result.isFailure(requested)) {
        // The song before stops too, so nothing plays under the name of a song that did not start.
        this.#engine.unload();
        this.#stamp(startMs, false);
        this.#update({ engineStatus: "error", error: requested.failure.message });
        this.#endWait("closed");

        if (renewing !== null) {
          this.#renewal = null;
          this.#tell(
            () =>
              PlayerObservation.cases.TicketRenewal.make({
                trigger: renewing.trigger,
                renewed: false,
              }),
            renewing.target,
          );
        }

        if (requested.failure instanceof SourceUnreachable) {
          this.#skipUnreachable(entry);
        } else if (before !== null) {
          this.#tell(() => PlayerObservation.cases.Unplayable.make({ reason: "refused" }), before);
        }

        return;
      }

      const resolved = requested.success;

      // The song starts where the listener left it, however long its ticket took: no clock is
      // shared with another player that kept time meanwhile. A group session's clock is, so a
      // session's song starts where that clock stands once the ticket is in.
      const wanted =
        this.#session === null ? startMs : this.#session.startAt(entry.itemId).positionMs;

      const start = Math.min(wanted, Math.max(0, track.durationMs - 1000));

      this.#loaded = {
        entry,
        profile: resolved.profile,
        url: resolved.source.url,
        renewAt: resolved.renewAt,
        playbackId: resolved.playbackId,
        origin: resolved.origin,
        listen: {
          ...(listen ?? NEW_LISTEN),
          fromMs: start,
          firstPlaybackId:
            (listen ?? NEW_LISTEN).firstPlaybackId ??
            (resolved.origin === "stream" ? resolved.playbackId : null),
        },
      };

      // A renewal under way ends here: a ticket came, or a copy on the device plays instead.
      this.#renewal = null;

      if (resolved.origin === "stream") {
        this.#ticketAnswered();
        this.#tell(() => attached(resolved.profile, this.#engine.name, this.#env.deviceModel));

        if (renewing !== null) {
          this.#tell(() =>
            PlayerObservation.cases.TicketRenewal.make({
              trigger: renewing.trigger,
              renewed: true,
            }),
          );
        }
      }

      this.#setPosition(start);
      this.#engineGeneration = generation;
      const plays = this.#wantPlaying;

      await this.#engine.load(resolved.source, start, plays);

      if (generation !== this.#generation || this.#snapshot.engineStatus === "error") return;

      // The engine holds this load's source now, whether or not it reported the start yet: the iOS
      // engine reports it on its next status update, after the load resolved.
      this.#loading = false;
      this.#update({ ready: { itemId: entry.itemId, load: generation } });

      if (this.#snapshot.engineStatus !== "playing" && this.#snapshot.engineStatus !== "paused") {
        // A start that still buffers plays by itself once it can, so a pause that came during the
        // load has to reach the engine now.
        if (plays && !this.#wantPlaying) this.#enginePause();

        return;
      }

      if (
        !this.#snapshot.autoplayBlocked &&
        this.#engine.samplePlayback().playing !== this.#wantPlaying
      ) {
        if (this.#wantPlaying) await this.#enginePlay();
        else this.#enginePause();
      }
    } finally {
      if (generation === this.#generation) this.#loading = false;
    }
  }

  /**
   * Moves on from `entry`, which nothing can play now, to the entry after it, so a song nobody can
   * reach never holds up the queue. The error stays on screen when no entry follows, or when the
   * one that follows was skipped too since a song last played, so a queue nothing can play stops.
   * A queue that no longer holds `entry`, as a phone's own queue of copies holds no song it can't
   * play, already moved on: the move to `entry` the core never confirmed ends, and the player
   * follows that queue's entry.
   */
  #skipUnreachable(entry: QueueEntry): void {
    // Only the session moves a session on; its song shows why it can't play here.
    if (this.#session !== null) return;

    this.#skipped.add(entry.itemId);
    const queue = this.#queue;
    const at = queue?.entries.findIndex((queued) => queued.itemId === entry.itemId) ?? -1;

    if (queue === null) return;

    if (at === -1) {
      if (this.#pendingJump?.itemId !== entry.itemId) return;
      this.#pendingJump = null;
      this.#follow(queue.current);

      return;
    }

    const index = nextIndex(at, queue.entries.length, queue.repeat);
    const following = index === null ? undefined : queue.entries[index];

    if (following === undefined || this.#skipped.has(following.itemId)) return;
    void this.#jumpTo(following.itemId, this.#wantPlaying);
  }

  /**
   * Stops `loaded`'s damaged copy while the media server is away and skips to the next song with a
   * copy, without asking the server for a stream.
   */
  #skipDamagedCopy(loaded: LoadedEntry): void {
    const positionMs = this.#livePositionMs();

    this.#generation += 1;
    this.#loading = false;
    this.#engine.unload();
    this.#loaded = { ...loaded, url: null, origin: null, playbackId: null, renewAt: null };
    this.#stamp(positionMs, false);
    this.#update({ engineStatus: "error", error: MEDIA_OFFLINE_MESSAGE });
    this.#skipUnreachable(loaded.entry);
  }

  #profileFor(track: Track, engine: EngineKind): MusicStreamProfile {
    const support = this.#engines.mse;
    const receiver = this.#receiver;

    if (engine === "cast" && receiver !== null) {
      return this.#transcode.has(track.id) ? "aac-320" : receiver.profileFor(track);
    }

    if (engine === "mse" && support !== null) {
      return chooseGaplessProfile(this.#snapshot.quality, track.lossless, support);
    }

    return this.#transcode.has(track.id)
      ? "aac-320"
      : chooseStreamProfile(this.#snapshot.quality, track.codec, this.#env.canPlay);
  }

  /**
   * Counts what the engine's report of the song at `positionMs` says the listener heard of the
   * loaded start, bounded by where the player's own clock puts the song before the report moves
   * it, and records the start in history once that reaches its share of the song
   * (`heardToCountMs`), once per start. No timer is involved, so a report the app hears late, as
   * after the phone held its JavaScript in the background, still counts what played meanwhile.
   */
  #hear(positionMs: number): void {
    const loaded = this.#loaded;

    if (loaded === null) return;
    const { entry, playbackId, listen } = loaded;

    const heardMs =
      listen.heardMs + heardBetween(listen.fromMs, positionMs, this.#livePositionMs());

    const due =
      !listen.recorded && playbackId !== null && heardMs >= heardToCountMs(entry.track.durationMs);

    this.#loaded = {
      ...loaded,
      listen: { ...listen, heardMs, fromMs: positionMs, recorded: listen.recorded || due },
    };

    if (due) {
      void this.#report(entry.track.id, playbackId, listen.began?.startedAt ?? this.#env.now());
    }

    if (!listen.ended && heardMs - this.#keptHeardMs >= KEEP_EVERY_MS) this.#keepListens();
  }

  /**
   * Notes how the loaded start began as it first plays: when, the time history keeps for it where
   * it can, and what the listening log keeps, which this device keeps from now on.
   */
  #noteStarted(): void {
    const loaded = this.#loaded;

    if (loaded === null || loaded.listen.began !== null) return;

    this.#loaded = {
      ...loaded,
      listen: { ...loaded.listen, began: this.#began(loaded.entry, loaded) },
    };

    this.#keepListens();
  }

  /** How a start of `entry` from `source` begins now. */
  #began(entry: QueueEntry, source: Pick<LoadedEntry, "playbackId" | "origin">): Began {
    const startedAt = this.#env.now();

    return {
      startedAt,
      playbackId: source.origin === "local" ? null : source.playbackId,
      autoplay: entry.autoplay,
      session: this.#session !== null,
      utcOffsetMinutes: this.#env.utcOffsetMinutes(startedAt),
    };
  }

  #closeWait(): void {
    const renewing = this.#renewal;

    // A start that ends while its fresh ticket is on its way stops waiting for it.
    if (renewing !== null) {
      this.#renewal = null;
      this.#tell(
        () =>
          PlayerObservation.cases.TicketRenewal.make({
            trigger: renewing.trigger,
            renewed: false,
            abandoned: true,
          }),
        renewing.target,
      );
    }

    this.#endWait("closed");
  }

  /**
   * Ends the loaded start as `end` in the listening log, once, and sends it. A start that never
   * played has nothing to record.
   */
  #endListen(end: ListenEnd): void {
    this.#closeWait();
    const loaded = this.#loaded ?? this.#suspended;
    const stoppedAt = this.#suspended?.stoppedAt;
    const reason = stoppedAt === undefined ? end : "stopped";

    this.#suspended = null;

    const finishedAt = this.#adoptionEnd;

    this.#adoptionEnd = null;

    const ended =
      loaded === null
        ? null
        : endedListen(
            loaded.entry,
            loaded.listen,
            finishedAt === null ? reason : "finished",
            finishedAt ?? stoppedAt ?? this.#env.now(),
          );

    if (loaded === null || ended === null) return;

    if (this.#loaded !== null) {
      this.#loaded = { ...this.#loaded, listen: { ...loaded.listen, ended: true } };
    }

    this.#unsent = [...this.#unsent, ended].slice(-UNSENT_KEPT);
    this.sendListens();
  }

  /** Keeps the ended starts not sent yet, and the playing one as if it stopped now. */
  #keepListens(): void {
    if (this.#left !== "taken") return;
    const loaded = this.#loaded ?? this.#suspended;

    const open =
      loaded === null
        ? null
        : endedListen(
            loaded.entry,
            loaded.listen,
            "stopped",
            this.#suspended?.stoppedAt ?? this.#env.now(),
          );

    this.#keptHeardMs = open?.heardMs ?? 0;
    this.#env.listens.keep(open === null ? this.#unsent : [...this.#unsent, open]);
  }

  /** Takes what players before this one left in the store, and sends it with this one's own. */
  async #takeLeft(run: number): Promise<void> {
    let left: ReadonlyArray<EndedListen>;

    try {
      left = await this.#env.listens.takeLeft();
    } catch {
      if (run === this.#leftRun) this.#left = "untaken";

      return;
    }

    if (run !== this.#leftRun) return;
    this.#left = "taken";
    this.#unsent = [...left, ...this.#unsent].slice(-UNSENT_KEPT);
    this.sendListens();
  }

  /**
   * Sends the ended starts not sent yet to the listening log, the ones no call carries already, as
   * once the server answers again. Each leaves the store once its call lands; one whose call fails
   * waits for the next send: the next start that ends, the next launch, or this.
   */
  sendListens(): void {
    this.#keepListens();
    const due = this.#unsent.filter((listen) => !this.#sending.has(listen));

    for (let at = 0; at < due.length; at += LISTENS_PER_CALL) {
      void this.#send(due.slice(at, at + LISTENS_PER_CALL));
    }
  }

  /**
   * Sends `listens` in one `music.play.end`, with the server clock's offset measured first, so the
   * times it saves don't depend on how long the call waits to be delivered. Its answer only takes
   * them out of what is unsent, so it changes nothing about the start playing now, however late it
   * lands.
   */
  async #send(listens: ReadonlyArray<EndedListen>): Promise<void> {
    for (const listen of listens) this.#sending.add(listen);

    try {
      const clockOffsetMs = await measureClockOffset(this.#commands.serverTime, this.#env.now);

      await this.#commands.end(listens, clockOffsetMs);
      const sent = new Set(listens);

      this.#unsent = this.#unsent.filter((listen) => !sent.has(listen));
      this.#keepListens();
    } catch {
      // Kept for the next send.
    } finally {
      for (const listen of listens) this.#sending.delete(listen);
    }
  }

  /** Records a start in history. A failure shows only while that start is still the one loaded. */
  async #report(trackId: string, playbackId: string, startedAt: number): Promise<void> {
    try {
      await this.#commands.report(trackId, playbackId, startedAt);
    } catch (error) {
      if (this.#loaded?.playbackId === playbackId)
        this.#update({ error: this.#env.describe(error) });
    }
  }

  #followingEntry(): QueueEntry | null {
    const queue = this.#queue;
    const loaded = this.#loaded;

    if (queue === null || loaded === null || this.#holdsEnd()) return null;

    const at = queue.entries.findIndex((entry) => entry.itemId === loaded.entry.itemId);

    if (at === -1) return null;

    const index = followingIndex(at, queue.entries.length, queue.repeat);

    return index === null ? null : (queue.entries[index] ?? null);
  }

  /**
   * The preload the player calls for now: the entry that plays next by itself, in the profile the
   * engine playing asks for. Null when nothing should load ahead.
   */
  #preloadRequest(): PreloadRequest | null {
    const engine = this.#snapshot.engine;

    if (this.#wantedEngine() !== engine) return null;
    const entry = this.#followingEntry();

    if (entry === null) return null;

    return {
      generation: this.#generation,
      entry,
      engine,
      profile: this.#profileFor(entry.track, engine),
    };
  }

  async #preloadFollowing(): Promise<void> {
    const loaded = this.#loaded;

    if (loaded === null || this.#preloaded !== null || this.#preloading !== null || this.#loading) {
      return;
    }

    if (loaded.entry.track.durationMs - this.#livePositionMs() > PRELOAD_LEAD_MS) return;
    const request = this.#preloadRequest();

    if (request === null) return;
    this.#preloading = request;
    const reach = this.#reach();
    const resolved = await this.#sources.resolve(request.entry.track, request.profile, reach);

    if (this.#preloading === request) this.#preloading = null;

    // Repeat one, a reordered queue, another song or another quality since the request each call
    // for another preload, or none.
    const wanted = this.#preloadRequest();

    if (Result.isFailure(resolved) || wanted === null || !samePreload(request, wanted)) return;

    // A stream answered just before the media server went away won't play.
    if (reach !== this.#reach() || (reach === "device" && resolved.success.origin !== "local")) {
      return;
    }

    this.#engine.preload(resolved.success.source);
    this.#preloaded = { entry: wanted.entry, ...resolved.success };
  }

  #dropStalePreload(): void {
    const preloaded = this.#preloaded;

    if (preloaded === null) return;
    const following = this.#followingEntry();

    if (following?.itemId === preloaded.entry.itemId) {
      this.#preloaded = { ...preloaded, entry: following };

      return;
    }

    this.#dropPreload();
  }

  #onEngineEvent = (event: EngineEvent): void => {
    // The outgoing source still sounds while the next one's ticket is out, and its position, its
    // failure, and its end describe a song the player has moved on from.
    if (this.#snapshot.radio !== null || this.#engineGeneration !== this.#generation) return;

    // Read before the event moves the player on, so moving on reaches the entry it moved from.
    const playedEntry = this.#aheadOf ?? this.#loaded?.entry.itemId ?? null;

    const sleeping = event.type === "ended" && this.#holdsEnd();
    this.#handleEngineEvent(event);

    if (sleeping) return;

    if (playedEntry !== null && this.#followers.size > 0) {
      const heard = FOLLOWER_EVENTS[event.type];

      if (heard !== null) this.#tellFollowers(playedEntry, heard);
    }
  };

  #handleEngineEvent(event: EngineEvent): void {
    switch (event.type) {
      case "time": {
        const { positionMs } = this.#engine.samplePlayback();

        this.#hear(positionMs);
        this.#setPosition(positionMs);
        void this.#preloadFollowing();
        break;
      }

      case "playing":
      case "paused": {
        // Even a stale play or pause event answers: this reads the engine as it is now. A wait
        // queued before a pause would not, so it leaves `#unanswered` up.
        this.#setUnanswered(false);
        const { playing } = this.#engine.samplePlayback();
        this.#setMoving(playing);

        if (playing) {
          this.#renewed = null;
          this.#skipped.clear();
          this.#endWait("playing");
        } else if (!this.#wantPlaying) {
          this.#endWait("paused");
        }

        this.#update(
          playing
            ? { engineStatus: "playing", autoplayBlocked: false }
            : { engineStatus: "paused" },
        );
        this.#showNowPlaying();

        if (playing) this.#noteStarted();
        break;
      }

      case "waiting": {
        this.#setMoving(false);
        this.#update({ engineStatus: "buffering" });

        if (this.#loaded !== null && this.#loaded.listen.began !== null) {
          this.#waitToHear(this.#loaded.entry, this.#loaded.listen);
        }

        break;
      }

      case "advanced": {
        this.#onAdvanced();
        break;
      }

      case "ended": {
        this.#setUnanswered(false);
        this.#setMoving(false);
        this.#onEnded();
        break;
      }

      case "error": {
        this.#setUnanswered(false);
        this.#setMoving(false);
        // A load the browser would not start without a tap still holds its source, paused: a
        // session's follower keeps it, held back, so the person's tap starts it in step.
        const ready = event.reason === "autoplay-blocked" ? this.#snapshot.ready : null;
        this.#update({ engineStatus: "error", ready });

        if (event.reason !== "autoplay-blocked") {
          this.#tell(() => engineFailed(this.#engine.name, event.reason, event.message));

          // A song that played went silent: the wait for it to play again is a stall.
          if (this.#loaded !== null && this.#loaded.listen.began !== null) {
            this.#waitToHear(this.#loaded.entry, this.#loaded.listen);
          }
        }

        void this.#onError(event.reason, event.message);
        break;
      }
    }
  }

  /** The engine moved to the preloaded song without a gap: it plays now, so the core follows. */
  #onAdvanced(): void {
    const preloaded = this.#preloaded;

    if (preloaded === null) return;
    this.#endListen("finished");

    this.#loaded = {
      entry: preloaded.entry,
      profile: preloaded.profile,
      url: preloaded.source.url,
      renewAt: preloaded.renewAt,
      playbackId: preloaded.playbackId,
      origin: preloaded.origin,
      listen: {
        ...NEW_LISTEN,
        began: this.#began(preloaded.entry, preloaded),
        firstPlaybackId: preloaded.origin === "stream" ? preloaded.playbackId : null,
      },
    };

    this.#keepListens();
    this.#preloaded = null;
    this.#setPosition(0);

    if (this.#session !== null) {
      // In a session only the session moves on, at the end on its clock (ADR 0017): the engine
      // plays ahead, and `#syncSession` keeps it while the session is still on the song before.
      this.#aheadOf = this.#snapshot.current;
      this.#pendingJump = { itemId: preloaded.entry.itemId, sentAt: this.#env.now() };
      this.#update({
        current: preloaded.entry.itemId,
        ready: { itemId: preloaded.entry.itemId, load: this.#generation },
      });
      this.#showNowPlaying();

      return;
    }

    const pending = this.#sendMove(preloaded.entry.itemId);
    this.#update({ current: preloaded.entry.itemId });
    this.#showNowPlaying();
    void this.#confirmJump(pending);
  }

  async #confirmJump(pending: PendingJump): Promise<void> {
    try {
      await this.#writeJump(pending);
    } catch (error) {
      if (this.#latestMove !== pending) return;
      this.#pendingJump = null;
      this.#update({ error: this.#env.describe(error) });
    }
  }

  #stopAtEnd(): void {
    this.#wantPlaying = false;
    this.#update({ engineStatus: "paused" });
    this.#engine.seek(0);
    this.#setPosition(0);
    this.#resumeAt = null;
    this.#env.resume.save(null);
    this.#showNowPlaying();
  }

  #onEnded(): void {
    const loaded = this.#loaded;

    if (this.#adopting) this.#adoptionEnd ??= this.#env.now();
    else this.#endListen("finished");

    const end = this.#sleepEnd;

    if (end !== null && loaded !== null && this.#holdsEnd()) {
      this.#stopAtEnd();
      void end
        .finish(loaded.entry.itemId)
        .catch((error) => this.#update({ error: this.#env.describe(error) }));

      return;
    }

    // A session's song waits at its end until the session moves on, on its clock.
    if (this.#session !== null) {
      this.#update({ engineStatus: "paused" });
      this.#showNowPlaying();

      return;
    }

    if (loaded !== null && this.#queue?.repeat === "one") {
      // A new start, so history records each repeat as a play.
      void this.#load(loaded.entry, 0);

      return;
    }

    const following = this.#followingEntry();

    if (following === null) {
      this.#stopAtEnd();

      return;
    }

    // A pause that reached the engine as the song ended holds for the song that follows.
    void this.#jumpTo(following.itemId, this.#wantPlaying);
  }

  async #onError(reason: EngineErrorReason, message: string): Promise<void> {
    if (reason === "autoplay-blocked") {
      this.#wantPlaying = false;
      this.#update({
        engineStatus: "paused",
        autoplayBlocked: true,
        error: AUTOPLAY_BLOCKED_MESSAGE,
      });
      this.#endWait("paused");

      return;
    }

    const loaded = this.#loaded;
    const url = loaded?.url ?? null;

    if (loaded?.origin === "local" && url !== null) {
      // A copy on this device that fails to play is damaged: it stops being offered, and the song
      // loads again from the server, or is skipped while the server can't be reached, as old
      // music's player recovered.
      this.#sources.discard(loaded.entry.track.id, url);

      if (this.#reach() === "device") {
        this.#skipDamagedCopy(loaded);

        return;
      }

      void this.#load(loaded.entry, this.#livePositionMs(), loaded.listen);

      return;
    }

    const baseUrl = url === null ? null : mediaBaseUrl(url);

    if (loaded === null || baseUrl === null) {
      this.#update({ engineStatus: "error", error: message });

      return;
    }

    const generation = this.#generation;

    const trigger: RenewalTrigger | null =
      reason === "expired"
        ? "expired"
        : this.#isExpired(loaded.renewAt)
          ? "due"
          : url !== null &&
              loaded.profile === "original" &&
              reason !== "network" &&
              (await Effect.runPromise(isStreamRefused(url)))
            ? "refused"
            : null;

    if (generation !== this.#generation) return;

    if (trigger !== null) {
      if (this.#renewed === loaded.entry.itemId) {
        this.#update({ engineStatus: "error", error: STREAM_REFUSED_MESSAGE });
        this.#giveUp("refused");

        return;
      }

      this.#renewed = loaded.entry.itemId;
      void this.#load(loaded.entry, this.#livePositionMs(), loaded.listen, trigger);

      return;
    }

    const health = await Effect.runPromiseExit(probeMediaHealth(baseUrl));

    if (generation !== this.#generation) return;

    if (Exit.isFailure(health)) {
      this.#goOffline(baseUrl);

      return;
    }

    if (this.#snapshot.engine === "mse" && reason !== "network") {
      this.#mseFailed = true;
      this.#tell(() =>
        PlayerDiagnostics.recovery("html-audio", `The gapless engine failed (${reason})`),
      );
      void this.#load(loaded.entry, this.#livePositionMs(), loaded.listen);

      return;
    }

    if (loaded.profile === "original" && !this.#transcode.has(loaded.entry.track.id)) {
      this.#transcode.add(loaded.entry.track.id);
      this.#tell(() =>
        PlayerDiagnostics.recovery("transcode", `The original failed to play (${reason})`),
      );
      void this.#load(loaded.entry, this.#livePositionMs(), loaded.listen);

      return;
    }

    this.#update({ engineStatus: "error", error: message });
    this.#giveUp("failed");
  }

  /**
   * Stops playback while the media server is away, and loads the current entry once it answers:
   * the song that stopped, from where it stopped, unless the listener moved on meanwhile.
   */
  #goOffline(baseUrl: string): void {
    const loaded = this.#loaded;
    const positionMs = this.#livePositionMs();

    this.#saveResume();
    this.#endWait("closed");
    this.#unload("continues", positionMs);

    if (loaded !== null) {
      this.#loaded = {
        entry: loaded.entry,
        profile: null,
        url: null,
        renewAt: null,
        playbackId: null,
        origin: null,
        listen: { ...loaded.listen, fromMs: positionMs },
      };
    }

    this.#update({
      mediaOnline: false,
      resumeAfterOutage: this.#wantPlaying,
      engineStatus: "error",
      error: MEDIA_OFFLINE_MESSAGE,
    });
    this.#stopHealthProbe();

    this.#healthFiber = Effect.runFork(
      waitForMedia(baseUrl).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            this.#healthFiber = null;

            // A copy on this device that plays meanwhile goes on.
            if (this.#loaded?.origin === "local") {
              this.#update({ mediaOnline: true, resumeAfterOutage: false });

              return;
            }

            this.#update({
              mediaOnline: true,
              resumeAfterOutage: false,
              engineStatus: "idle",
              error: null,
            });
            void this.#loadCurrent();
          }),
        ),
      ),
    );
  }

  /** Where sources may come from now: only this device while the media server is away. */
  #reach(): SourceReach {
    return this.#snapshot.mediaOnline ? "any" : "device";
  }

  #stopHealthProbe(): void {
    if (this.#healthFiber === null) return;
    Effect.runFork(Fiber.interrupt(this.#healthFiber));
    this.#healthFiber = null;
  }

  /** The loaded playback, when it streams under a ticket its reports can go out with. */
  #reportTarget(): ReportedPlayback | null {
    const loaded = this.#loaded;

    if (loaded?.origin !== "stream" || loaded.url === null || loaded.playbackId === null) {
      return null;
    }

    return {
      streamUrl: loaded.url,
      playbackId: loaded.playbackId,
      startId: loaded.listen.firstPlaybackId ?? loaded.playbackId,
    };
  }

  /**
   * Reports what `observe` builds to `target`, the loaded playback by default. A report never
   * breaks playback: one that fails to build is lost.
   */
  #tell(
    observe: () => PlayerObservation,
    target: ReportedPlayback | null = this.#reportTarget(),
  ): void {
    if (target === null) return;

    try {
      this.#env.reports.report(target, observe());
    } catch {
      // Lost, as a report the media service never receives is.
    }
  }

  /**
   * Starts the wait to hear `listen`, a start of `entry`, while the listener wants it playing: its
   * startup, from when the listener asked for it, until it first plays; or a stall once it played.
   * The wait reports to `target`, the start's playback, which is the loaded one by default. A wait
   * under way goes on.
   */
  #waitToHear(
    entry: QueueEntry,
    listen: Listen,
    target: ReportedPlayback | null = this.#reportTarget(),
  ): void {
    if (!this.#wantPlaying || this.#wait !== null) return;
    const now = this.#env.monotonicNow();

    if (listen.began !== null) {
      this.#wait = { kind: "stall", since: now, ticketAt: null, target };
      this.#stallNotice = (this.#env.schedule ?? scheduleWithTimer)(() => {
        this.#stallNotice = null;

        if (this.#wait !== null) this.#noticeStall(this.#wait);
      }, STALL_NOTICE_MS);

      return;
    }

    const early = this.#early;

    const since =
      early !== null &&
      early.trackId === entry.track.id &&
      (early.itemId === null || early.itemId === entry.itemId)
        ? early.askedAt
        : now;

    this.#wait = { kind: "startup", since, ticketAt: null, target };
  }

  /**
   * A ticket for the loaded start answered: the wait under way reports to its playback from now on,
   * and a startup counts the time its first ticket took.
   */
  #ticketAnswered(): void {
    const wait = this.#wait;

    if (wait === null) return;

    const ticketAt =
      wait.kind === "startup" && wait.ticketAt === null ? this.#env.monotonicNow() : wait.ticketAt;

    this.#wait = { ...wait, ticketAt, target: this.#reportTarget() };
  }

  /**
   * Reports that `stall` began, at the place it waits now: a seek's wait can begin before the player
   * takes in where the seek went.
   */
  #noticeStall(stall: StartWait): void {
    this.#tell(() => stallStarted(this.#livePositionMs()), stall.target);
  }

  /**
   * Ends the wait under way as `endedBy`, reported to the playback the wait reports to. A stall
   * shorter than `STALL_NOTICE_MS` reports nothing; one that lasted longer before its first line
   * could go out reports both lines now.
   */
  #endWait(endedBy: WaitEndedBy): void {
    const wait = this.#wait;

    if (wait === null) return;
    this.#wait = null;
    const now = this.#env.monotonicNow();
    const unnoticed = this.#stallNotice;

    if (unnoticed !== null) {
      unnoticed();
      this.#stallNotice = null;

      if (now - wait.since < STALL_NOTICE_MS) return;
      this.#noticeStall(wait);
    }

    this.#tell(() => waitEnded(wait, now, this.#livePositionMs(), endedBy), wait.target);
  }

  /** The player stopped trying to play the loaded song, for `reason`. */
  #giveUp(reason: "refused" | "failed"): void {
    this.#endWait("closed");
    this.#tell(() => PlayerObservation.cases.Unplayable.make({ reason }));
  }

  #showNowPlaying(): void {
    const track = this.#loaded?.entry.track ?? null;

    this.#env.nowPlaying.show(track, this.#isAudible(), this.#livePositionMs());
  }
}
