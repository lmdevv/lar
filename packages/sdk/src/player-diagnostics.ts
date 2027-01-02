import {
  AudioRendition,
  type ClientDiagnosticEvent,
  ClientDiagnosticsRequest,
  type ClientPlatform,
  DeviceModel,
  DIAGNOSTICS_ROUTES,
  LanguageTag,
  MAX_CLIENT_EVENTS,
  PlayerObservation,
  type PlayerEngine,
  type RecoveryAction,
  type StartupStages,
  type SubtitleChoice,
  ViewerAction,
} from "@lar-media/contracts/diagnostics";
import type { PlaybackSessionId } from "@lar-media/contracts/ids";
import type { SubtitleTrack } from "@lar-media/contracts/media-playback";
import type { SkippableSegment } from "@lar-media/contracts/segments";
import type { SleepChoice } from "@lar-media/contracts/sleep-timer";
import {
  Array as Arr,
  Clock,
  Duration,
  Effect,
  Option,
  Predicate,
  Queue,
  Redacted,
  Schedule,
  Schema,
  Semaphore,
} from "effect";
import type { Scope } from "effect";

import { baseUrl, encodeJson, mediaUrl, requestPlayback } from "./media-http";
import type { PlaybackCallError } from "./media-http";
import type { Playback } from "./playback";
import type { PlayerEvent, PlayerPort } from "./room-sync/player-port";
import { TransportError } from "./sdk-errors";

const MAX_REASON_LENGTH = 120;

/** A recovery the player took after a failure `reason` describes, cut to what the service takes. */
export const recovery = (action: RecoveryAction, reason: string): PlayerObservation =>
  PlayerObservation.cases.Recovery.make({ action, reason: reason.slice(0, MAX_REASON_LENGTH) });

const decodeRendition = Schema.decodeOption(AudioRendition);

const renditionDroppingBadLanguage = (
  codec: string,
  channels: number,
  language: string | null | undefined,
): Option.Option<AudioRendition> =>
  Option.orElse(
    Option.flatMap(Option.fromNullishOr(language), (tag) =>
      decodeRendition({ codec, channels, language: tag }),
    ),
    () => decodeRendition({ codec, channels }),
  );

const audioOf = ({ started, stream }: Playback): Option.Option<AudioRendition> =>
  Option.flatMap(Option.fromNullishOr(stream.audio), ({ streamIndex, codec, channels }) =>
    renditionDroppingBadLanguage(
      codec,
      channels,
      started.file.probe.audio.find((each) => each.index === streamIndex)?.language,
    ),
  );

const decodeDeviceModel = Schema.decodeOption(DeviceModel);

const decodeLanguage = Schema.decodeOption(LanguageTag);

const languageField = (language: string | null | undefined): { readonly language?: LanguageTag } =>
  Option.match(Option.flatMap(Option.fromNullishOr(language), decodeLanguage), {
    onNone: () => ({}),
    onSome: (tag) => ({ language: tag }),
  });

/** `seconds` as a report may carry it: finite and not negative. */
const reportable = (seconds: number): number =>
  Number.isFinite(seconds) ? Math.max(0, seconds) : 0;

/** One `ViewerActed` observation at `positionSeconds`, clamped to a non-negative finite number. */
export const viewerActed = (positionSeconds: number, action: ViewerAction): PlayerObservation =>
  PlayerObservation.cases.ViewerActed.make({
    positionSeconds: reportable(positionSeconds),
    action,
  });

/** A `Seek` viewer action to `toSeconds`, clamped to a non-negative finite number. */
export const seekAction = (toSeconds: number): ViewerAction =>
  ViewerAction.cases.Seek.make({ toSeconds: reportable(toSeconds) });

/** A `Skip` viewer action over `segment` to `toSeconds`, clamped as a seek's target. */
export const skipAction = (segment: SkippableSegment["kind"], toSeconds: number): ViewerAction =>
  ViewerAction.cases.Skip.make({ segment, toSeconds: reportable(toSeconds) });

/** An `AudioTrack` viewer action, dropping an unrecognized or out-of-bounds language tag. */
export const audioTrackAction = (streamIndex: number, language?: string | null): ViewerAction =>
  ViewerAction.cases.AudioTrack.make({
    streamIndex,
    ...languageField(language),
  });

const EMBEDDED_SUBTITLE_ID = /^e(\d+)$/u;

const subtitleChoiceOf = (
  track: Pick<SubtitleTrack, "id" | "source" | "language"> | null | undefined,
): SubtitleChoice | null => {
  if (track === null || track === undefined) return null;

  if (track.source === "embedded") {
    const match = EMBEDDED_SUBTITLE_ID.exec(track.id);

    if (match !== null) {
      return {
        source: "embedded",
        streamIndex: Number(match[1]),
        ...languageField(track.language),
      };
    }
  }

  return { source: "sidecar", ...languageField(track.language) };
};

/** A `Subtitles` viewer action: `null` turns subtitles off; otherwise embedded or sidecar. */
export const subtitlesAction = (
  track: Pick<SubtitleTrack, "id" | "source" | "language"> | null | undefined,
): ViewerAction => ViewerAction.cases.Subtitles.make({ track: subtitleChoiceOf(track) });

/** A `SleepTimer` viewer action: `null` turns the timer off. */
export const sleepTimerAction = (choice: SleepChoice | null): ViewerAction =>
  ViewerAction.cases.SleepTimer.make({
    choice: choice === null ? "off" : choice.kind === "itemEnd" ? "item-end" : choice.minutes,
  });

/** The `deviceModel` field of an `Attached` report: left out when `model` is not one it may carry. */
export const deviceModelField = (
  model: string | null | undefined,
): { readonly deviceModel?: DeviceModel } =>
  Option.match(Option.flatMap(Option.fromNullishOr(model), decodeDeviceModel), {
    onNone: () => ({}),
    onSome: (deviceModel) => ({ deviceModel }),
  });

/**
 * The stream of `playback` attached to a player of `engine`, with the audio rendition it plays and
 * the device's hardware identifier when recognized.
 */
export const attached = (
  playback: Playback,
  engine: PlayerEngine,
  deviceModel?: string | null,
): PlayerObservation =>
  PlayerObservation.cases.Attached.make({
    mode: playback.stream.mode,
    engine,
    ...Option.match(audioOf(playback), { onNone: () => ({}), onSome: (audio) => ({ audio }) }),
    ...deviceModelField(deviceModel),
  });

/**
 * A point a player reaches on the way from the viewer's play intent to the first frame. Each
 * player reports the stages it can see.
 */
export type StartupStage = "negotiated" | "manifestLoaded" | "firstFragmentLoaded" | "firstFrame";

const STAGE_FIELDS = {
  negotiated: "negotiatedMs",
  manifestLoaded: "manifestLoadedMs",
  firstFragmentLoaded: "firstFragmentMs",
  firstFrame: "firstFrameMs",
} as const satisfies Record<StartupStage, keyof StartupStages>;

interface StartupTrace {
  readonly intentAt: number;
  readonly reached: ReadonlyMap<StartupStage, number>;
  /** A startup already went out with these stages; a later one of the intent gets none. */
  readonly reported: boolean;
}

const stagesOf = ({ intentAt, reached }: StartupTrace): StartupStages => {
  const stages: { -readonly [Field in keyof StartupStages]: StartupStages[Field] } = {};

  for (const [stage, at] of reached) {
    stages[STAGE_FIELDS[stage]] = Math.max(0, Math.round(at - intentAt));
  }

  return stages;
};

/** Records what a player saw. */
export interface Recorder {
  /**
   * Notes `observation` as happening now, in the stream playing now; it goes out with the next
   * batch. Never blocks or fails.
   */
  readonly record: (observation: PlayerObservation) => void;
  /**
   * The viewer asked to play at `at` (now by default). The next startup reports its stages from
   * here; an earlier intent's stages are dropped.
   */
  readonly intent: (at?: number) => void;
  /** The player reached `stage` now; only the first time after the latest intent counts. */
  readonly reached: (stage: StartupStage) => void;
  /** The latest play intent, until the session it started first plays. */
  readonly intentAt: () => Option.Option<number>;
  /**
   * The page or app goes away and may not come back: starts sending all that is noted now, rather
   * than with the next batch. Recording goes on if it does come back.
   */
  readonly leave: () => void;
  /**
   * Ends a startup or stall in progress as `closed` and samples dropped frames one last time,
   * reading the player now, so a caller can release the player right after. The player is never
   * read again; closing the scope sends what is queued. Closing twice does nothing more.
   */
  readonly close: () => void;
}

/** Frames the decoder has dropped and decoded since the element or player was created. */
export interface FrameCounts {
  readonly dropped: number;
  readonly decoded: number;
}

/** Where the recorder sends events and what it samples on its own. */
export interface Options {
  readonly platform: ClientPlatform;
  /**
   * The playback playing now, if one does. An event goes out with the token of the playback that
   * played when it happened, or else the last one that played: a token stays good for its
   * session's last events once the session ended.
   */
  readonly playback: () => Option.Option<Playback>;
  /** Seconds the player holds ahead of its position. */
  readonly bufferedAheadSeconds: () => number;
  /** The decoder's frame counts, where the platform reports them. */
  readonly frames: () => Option.Option<FrameCounts>;
  /**
   * Sends one batch, such as `MediaServer.reportClientEvents` as the signed-in person; when absent,
   * the batch goes to the playback's media service with only its token.
   */
  readonly send?: (request: ClientDiagnosticsRequest) => Promise<void>;
}

const FLUSH_INTERVAL = Duration.seconds(5);

const FINAL_FLUSH_TIMEOUT = Duration.seconds(2);

/** Consecutive seeks, speed changes, or subtitle delay adjustments closer than this merge into one. */
const MERGE_WINDOW_MS = 1_000;

const MAX_PENDING = 500;

const MAX_AGE_MS = 600_000;

interface Pending {
  readonly observation: PlayerObservation;
  readonly at: number;
  readonly playback: Playback;
}

type MergeKind = "seek" | "speed" | "subtitle-delay";

const mergeKindOf = (action: ViewerAction): MergeKind | null => {
  if (ViewerAction.guards.Seek(action)) return "seek";

  if (ViewerAction.guards.Speed(action)) return "speed";

  if (ViewerAction.guards.SubtitleDelay(action)) return "subtitle-delay";

  return null;
};

interface HeldAction {
  readonly kind: MergeKind;
  readonly positionSeconds: number;
  readonly action: ViewerAction;
  readonly firstAt: number;
  readonly lastAt: number;
  readonly playback: Playback;
}

interface Wait {
  readonly kind: "startup" | "stall";
  readonly since: number;
}

type WaitEndedBy = Extract<PlayerObservation, { readonly _tag: "StartupEnded" }>["endedBy"];

interface EndedStartup {
  readonly positionSeconds: number;
  readonly durationMs: number;
  readonly endedBy: WaitEndedBy;
  readonly at: number;
  readonly playback: Playback;
}

interface FragmentLoads {
  readonly sessionId: PlaybackSessionId;
  readonly count: number;
}

const toEvents = (
  pending: ReadonlyArray<Pending>,
  now: number,
): ReadonlyArray<ClientDiagnosticEvent> =>
  pending.flatMap(({ observation, at, playback }): ReadonlyArray<ClientDiagnosticEvent> => {
    const ageMs = Math.max(0, Math.round(now - at));

    if (ageMs > MAX_AGE_MS) return [];

    return [
      Option.match(Option.fromNullishOr(playback.stream.streamId), {
        onNone: () => ({ ageMs, observation }),
        onSome: (id) => ({ ageMs, streamId: id, observation }),
      }),
    ];
  });

const batches = <A>(events: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(events.length / MAX_CLIENT_EVENTS) }, (_, index) =>
    events.slice(index * MAX_CLIENT_EVENTS, (index + 1) * MAX_CLIENT_EVENTS),
  );

/**
 * Sends one batch of a player's events to the media service at `mediaBaseUrl` with only the
 * batch's token, as movies' and music's players both report. `keepalive` lets a small batch go out
 * while its page closes.
 */
export const postClientEvents = (
  mediaBaseUrl: string,
  request: ClientDiagnosticsRequest,
  keepalive = false,
): Effect.Effect<void, PlaybackCallError> =>
  Effect.flatMap(encodeJson(ClientDiagnosticsRequest, request), (body) =>
    requestPlayback(
      {
        operation: "playback.diagnostics",
        url: `${baseUrl(mediaBaseUrl)}${DIAGNOSTICS_ROUTES.clientEvents}`,
        method: "POST",
        body: Option.some(body),
        bearer: Option.none(),
        keepalive,
      },
      Schema.Null,
    ),
  );

const send = (
  playback: Playback,
  options: Options,
  events: ReadonlyArray<ClientDiagnosticEvent>,
): Effect.Effect<void> =>
  Effect.forEach(
    batches(events),
    (batch) => {
      const request: ClientDiagnosticsRequest = {
        token: Redacted.make(playback.started.token),
        platform: options.platform,
        events: batch,
      };

      const viaServer = options.send;

      const sent: Effect.Effect<void, PlaybackCallError> =
        viaServer === undefined
          ? Effect.flatMap(mediaUrl(playback.started, ""), (base) =>
              postClientEvents(base, request),
            )
          : Effect.tryPromise({
              try: () => viaServer(request),
              catch: (cause) =>
                new TransportError({
                  operation: "playback.diagnostics",
                  message: "Transport failed during playback.diagnostics: the batch was not sent",
                  cause,
                }),
            });

      return sent.pipe(
        Effect.catch((error) => Effect.logDebug("PlayerDiagnostics.dropped", error)),
      );
    },
    { discard: true },
  );

/**
 * Records how long each of `player`'s playback sessions takes to start, its stalls after that, and
 * the platform's own events until the scope closes, sending them in batches with the playback
 * `options.playback` names.
 */
export const reportDiagnostics = Effect.fn("PlayerDiagnostics.report")(function* (
  player: PlayerPort,
  options: Options,
): Effect.fn.Return<Recorder, never, Scope.Scope> {
  const context = yield* Effect.context();
  const clock = yield* Clock.Clock;
  const queue = yield* Queue.sliding<Pending>(MAX_PENDING);
  const oneBatchAtATime = yield* Semaphore.make(1);

  const state = {
    waiting: Option.none<Wait>(),
    lastPlayback: Option.none<Playback>(),
    played: Option.none<PlaybackSessionId>(),
    counted: { dropped: 0, decoded: 0 } satisfies FrameCounts,
    trace: Option.none<StartupTrace>(),
    held: Option.none<EndedStartup>(),
    heldAction: Option.none<HeldAction>(),
    fragments: Option.none<FragmentLoads>(),
    closed: false,
  };

  const playbackNow = (): Option.Option<Playback> =>
    Option.orElse(options.playback(), () => state.lastPlayback);

  const resolvePlayback = (): Option.Option<Playback> => {
    const playback = playbackNow();

    state.lastPlayback = playback;

    return playback;
  };

  const numbered = (observation: PlayerObservation, playback: Playback): PlayerObservation => {
    const { sessionId } = playback.started;

    if (
      !Predicate.isTagged(observation, "FragmentLoaded") ||
      Option.contains(state.played, sessionId)
    ) {
      return observation;
    }

    const index = Option.match(state.fragments, {
      onNone: () => 0,
      onSome: (loads) => (loads.sessionId === sessionId ? loads.count : 0),
    });

    state.fragments = Option.some({ sessionId, count: index + 1 });

    return observation.index === undefined
      ? PlayerObservation.cases.FragmentLoaded.make({ ...observation, index })
      : observation;
  };

  const releaseHeldAction = (): void => {
    const held = state.heldAction;

    state.heldAction = Option.none();

    if (Option.isSome(held)) {
      const { positionSeconds: atSeconds, action, firstAt, playback } = held.value;

      Queue.offerUnsafe(queue, {
        observation: PlayerObservation.cases.ViewerActed.make({
          positionSeconds: atSeconds,
          action,
        }),
        at: firstAt,
        playback,
      });
    }
  };

  const releaseOverdueAction = (): void => {
    const now = clock.currentTimeMillisUnsafe();

    if (
      Option.exists(
        state.heldAction,
        ({ lastAt }) => now - lastAt >= MERGE_WINDOW_MS || now < lastAt,
      )
    ) {
      releaseHeldAction();
    }
  };

  const note = (observation: PlayerObservation): void => {
    const playback = resolvePlayback();

    if (Option.isNone(playback)) return;
    const now = clock.currentTimeMillisUnsafe();

    if (Predicate.isTagged(observation, "ViewerActed")) {
      const kind = mergeKindOf(observation.action);

      if (kind !== null) {
        const held = state.heldAction;

        if (
          Option.isSome(held) &&
          held.value.kind === kind &&
          held.value.playback.started.sessionId === playback.value.started.sessionId &&
          now >= held.value.lastAt &&
          now - held.value.lastAt < MERGE_WINDOW_MS
        ) {
          state.heldAction = Option.some({
            ...held.value,
            action: observation.action,
            lastAt: now,
            playback: playback.value,
          });

          return;
        }

        releaseHeldAction();
        state.heldAction = Option.some({
          kind,
          positionSeconds: observation.positionSeconds,
          action: observation.action,
          firstAt: now,
          lastAt: now,
          playback: playback.value,
        });

        return;
      }

      releaseHeldAction();
    }

    Queue.offerUnsafe(queue, {
      observation: numbered(observation, playback.value),
      at: now,
      playback: playback.value,
    });
  };

  const sendStartup = ({ at, playback, ...ended }: EndedStartup): void => {
    Queue.offerUnsafe(queue, {
      observation: PlayerObservation.cases.StartupEnded.make({
        ...ended,
        ...Option.match(
          Option.filter(state.trace, (trace) => !trace.reported),
          { onNone: () => ({}), onSome: (trace) => ({ stages: stagesOf(trace) }) },
        ),
      }),
      at,
      playback,
    });

    state.trace = Option.map(state.trace, (trace) => ({ ...trace, reported: true }));
  };

  const releaseHeld = (): void => {
    const held = state.held;

    state.held = Option.none();

    if (Option.isSome(held)) sendStartup(held.value);
  };

  const endStartup = (ended: Omit<EndedStartup, "at" | "playback">): void => {
    const playback = resolvePlayback();

    if (Option.isNone(playback)) return;
    const startup = { ...ended, at: clock.currentTimeMillisUnsafe(), playback: playback.value };

    // A player can say it plays before it shows a frame, so the first frame may still come.
    const framePending = Option.exists(state.trace, (trace) => !trace.reached.has("firstFrame"));

    if (ended.endedBy === "playing" && framePending) state.held = Option.some(startup);
    else sendStartup(startup);
  };

  const intent = (at: number = clock.currentTimeMillisUnsafe()): void => {
    if (state.closed) return;
    releaseHeld();
    state.trace = Option.some({ intentAt: at, reached: new Map(), reported: false });
  };

  const reached = (stage: StartupStage): void => {
    if (state.closed || Option.isNone(state.trace) || state.trace.value.reached.has(stage)) return;
    const trace = state.trace.value;

    state.trace = Option.some({
      ...trace,
      reached: new Map(trace.reached).set(stage, clock.currentTimeMillisUnsafe()),
    });

    if (stage === "firstFrame") releaseHeld();
  };

  const intentAt = (): Option.Option<number> => Option.map(state.trace, (trace) => trace.intentAt);

  const positionSeconds = () => Math.max(0, player.positionMs() / 1000);

  const where = () => ({
    positionSeconds: positionSeconds(),
    bufferedAheadSeconds: Math.max(0, options.bufferedAheadSeconds()),
  });

  const startWait = (): void => {
    const session = Option.map(playbackNow(), (playback) => playback.started.sessionId);

    const kind = Option.exists(session, (id) => Option.contains(state.played, id))
      ? "stall"
      : "startup";

    state.waiting = Option.some({ kind, since: clock.currentTimeMillisUnsafe() });

    if (kind === "stall") note(PlayerObservation.cases.BufferingStarted.make(where()));
  };

  const endWait = (endedBy: WaitEndedBy): void => {
    if (Option.isNone(state.waiting)) return;
    const { kind, since } = state.waiting.value;
    const durationMs = Math.max(0, Math.round(clock.currentTimeMillisUnsafe() - since));

    state.waiting = Option.none();

    if (kind === "stall") {
      note(PlayerObservation.cases.BufferingEnded.make({ ...where(), durationMs, endedBy }));
    } else {
      endStartup({ positionSeconds: positionSeconds(), durationMs, endedBy });
    }
  };

  const onPlayerEvent = (event: PlayerEvent): void => {
    if (state.closed) return;

    if (event === "waiting" && Option.isNone(state.waiting) && !player.isPaused()) {
      startWait();
    } else if (event === "playing") {
      endWait(event);
      state.played = Option.map(playbackNow(), (playback) => playback.started.sessionId);

      if (Option.isNone(state.held)) state.trace = Option.none();
    } else if (event === "paused") {
      endWait(event);
    }
  };

  const sampleFrames = (): void => {
    if (state.closed) return;
    const counts = options.frames();

    if (Option.isNone(counts)) return;
    const dropped = counts.value.dropped - state.counted.dropped;
    const decoded = counts.value.decoded - state.counted.decoded;

    state.counted = counts.value;

    if (dropped > 0 && decoded >= 0)
      note(PlayerObservation.cases.DroppedFrames.make({ dropped, decoded }));
  };

  const close = (): void => {
    if (state.closed) return;
    endWait("closed");
    releaseHeld();
    releaseHeldAction();
    sampleFrames();
    state.closed = true;
  };

  const releaseOverdue = (): void => {
    const now = clock.currentTimeMillisUnsafe();

    if (Option.exists(state.held, ({ at }) => now - at >= Duration.toMillis(FLUSH_INTERVAL))) {
      releaseHeld();
    }

    releaseOverdueAction();
  };

  const sendNoted = Effect.gen(function* () {
    const queued = yield* Queue.clear(queue);

    // What followed a held action waits for it: the server places each batch on its own clock.
    const heldSince = Option.match(state.heldAction, {
      onNone: () => Infinity,
      onSome: ({ firstAt }) => firstAt,
    });

    const pending = queued.filter(({ at }) => at < heldSince);

    Queue.offerAllUnsafe(
      queue,
      queued.filter(({ at }) => at >= heldSince),
    );
    const now = yield* Clock.currentTimeMillis;
    const byToken = Arr.groupBy(pending, (each) => each.playback.started.token);

    yield* Effect.forEach(
      Object.values(byToken),
      (group) => send(group[0].playback, options, toEvents(group, now)),
      // At once, as a page that goes away may not see the first answer.
      { concurrency: "unbounded", discard: true },
    );
  });

  const flush = oneBatchAtATime.withPermits(1)(
    Effect.andThen(
      Effect.sync(() => {
        releaseOverdue();
        sampleFrames();
      }),
      sendNoted,
    ),
  );

  // A batch on its way may outlast the page, so this one does not wait its turn.
  const leave = (): void => {
    if (state.closed) return;
    releaseHeldAction();
    sampleFrames();
    Effect.runForkWith(context)(sendNoted);
  };

  yield* Effect.acquireRelease(
    Effect.sync(() => player.subscribe(onPlayerEvent)),
    (unsubscribe) => Effect.sync(unsubscribe),
  );
  yield* Effect.forkScoped(Effect.repeat(Effect.delay(flush, FLUSH_INTERVAL), Schedule.forever));
  yield* Effect.addFinalizer(() =>
    Effect.sync(close).pipe(
      Effect.andThen(flush),
      Effect.timeout(FINAL_FLUSH_TIMEOUT),
      Effect.ignore,
    ),
  );

  return { record: note, intent, reached, intentAt, leave, close } satisfies Recorder;
});
