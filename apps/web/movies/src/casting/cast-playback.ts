/**
 * One start continued on a Chromecast: the imperative shell of casting.
 *
 * Casting keeps the page's start (and its ticket): the receiver gets its own stream, negotiated
 * with the Chromecast's profile at the position the page reached, the page's element lets go of
 * its own (`handOff`), and the controller's output switches to the receiver, so progress keeps
 * reaching the core and a group session follows the TV. Each stream the receiver takes, after a
 * reload or a seek the media server moved, goes to the controller (`playsElsewhere`), whose
 * `playing` stream info describes. The receiver's URLs carry a receiver credential the media
 * server lends for the start, never its ticket (ADR 0011), and that credential lasts as long as
 * the stream's admission while the session is live (D46), so nothing renews it. Subtitles,
 * audio, and quality chosen on the page reach the receiver. A seek outside what an HLS stream has
 * produced moves the stream first (`seekStream`), as the page's own player does, because the
 * receiver would otherwise ask for segments of a generation that is gone; a seek within it happens
 * on the receiver at once. A stream whose ticket expired, or whose session the
 * server no longer knows, takes a new start (`startHandedOff`) and loads again where the TV was.
 * A receiver that refuses a stream, or a start that can no longer play, ends the cast through
 * `onLost`. Another sender's media taking the receiver, such as a second tab's movie or a song cast
 * from `/music`, ends the cast on the page's side at once, paused where the TV was, and `onTaken`
 * hears it so the page leaves the session with that media playing on. Ending the cast stops the
 * receiver's stream and continues on the page where the TV was. A start whose ticket expired before
 * the cast takes a new start first, as one expiring mid-cast does.
 *
 * Every load on the receiver has a number, and what the receiver says applies only to the newest
 * load (ADR 0018): an answer to an older `loadMedia`, and the end or failure of the media an older
 * load put there, change nothing. A load also belongs to one cast session, which ends when the
 * caller aborts the `sessionEnd` it gave `start`, and stream info hears of a stream in one place,
 * `#report`, under one rule: a stream is reported once the receiver took the load that carries it,
 * and only while that load is the newest of a session still in force, so a cast that ended, or a
 * session its caller ended or replaced, reports nothing more.
 */
import { castCapabilities } from "@lar-media/contracts/cast";
import type { NegotiateResponse } from "@lar-media/contracts/media-playback";
import { Milliseconds } from "@lar-media/contracts/units";
import { Playback } from "@lar-media/sdk/effect";
import type { PlaybackCallError } from "@lar-media/sdk/effect";
import { Option, Predicate, Redacted, Result } from "effect";

import { isUnhonoured } from "@/playback/playback-controller";
import type { HandedOffRevert, PlaybackController } from "@/playback/playback-controller";
import type { QualityChoice } from "@/playback/quality";
import { runSdk } from "@/playback/sdk-calls";
import { heldPlayer } from "@/playback/switchable-player";

import type { CastLoadRequest, CastSession } from "./cast-api";
import { CastPlayer } from "./cast-player";
import { castLoadPlan, castTrackIds } from "./cast-profile";
import type { CastItem, CastLoadPlan } from "./cast-profile";
import type { CastSdk } from "./cast-sdk";

/**
 * What a Chromecast is asked to play. The web sender SDK names a device but reports neither its
 * model nor its codecs (`chrome.cast.Receiver`), so every device gets the profile all of them
 * play; 4K, HEVC, and HDR wait for senders that know the model.
 */
const CAST_CAPABILITIES = castCapabilities(undefined);

/** What a viewer reads when casting cannot start. */
export type CastFailure =
  /** The media server has no stream this device plays. */
  | "unsupported"
  /** The receiver refused or could not load the stream. */
  | "load-failed"
  /** The page had nothing playing to cast. */
  | "not-ready";

/** The number of a cast's first load, the one `start` makes. */
const FIRST_LOAD = 1;

/** How long a reload waits before it tries again while the media server cannot answer. */
const RETRY_MS = 30_000;

/**
 * How far past the receiver's position a seek stays on the receiver: the media server produces
 * well ahead of what a player asked for, so this part of a generation is there already.
 */
const IN_PLACE_AHEAD_MS = 30_000;

/** Failures that may pass: the media server unreachable or busy. */
const PASSING_FAILURES = [
  "TransportError",
  "TranscodeCapacityReached",
  "InsufficientTranscodeSpace",
  "FileResolverUnavailable",
  "SegmentNotReady",
] as const;

const mayPass = (failure: { readonly _tag: string }): boolean =>
  PASSING_FAILURES.some((tag) => Predicate.isTagged(failure, tag));

/** Failures a new start answers: the ticket expired, or the server no longer has the session. */
const needsNewStart = (failure: PlaybackCallError): boolean =>
  Predicate.isTagged(failure, "PlaybackSessionEnded") ||
  (Predicate.isTagged(failure, "PlaybackTokenInvalid") && failure.reason === "expired");

/** Why a cast ended by itself, as the viewer reads it. */
const LOST = {
  refused: "The TV couldn't play this. Continuing here.",
  ended: "This can no longer play on the TV. Continuing here.",
  failed: "The TV stopped playing this. Continuing here.",
  taken: "Something else is playing on the TV now. Continuing here.",
} as const;

const loadRequest = (sdk: CastSdk, plan: CastLoadPlan, autoplay: boolean): CastLoadRequest => {
  const { media, Image } = sdk.cast;
  const info = new media.MediaInfo(plan.contentUrl, plan.contentType);
  const episode = plan.item.episode;

  const metadata =
    episode === null ? new media.MovieMediaMetadata() : new media.TvShowMediaMetadata();

  metadata.title = plan.item.title;
  metadata.images = plan.item.imageUrl === null ? [] : [new Image(plan.item.imageUrl)];

  if (episode !== null) {
    metadata.seriesTitle = episode.seriesTitle;
    metadata.season = episode.season;
    metadata.episode = episode.episode;
  }

  info.contentUrl = plan.contentUrl;
  info.streamType = "BUFFERED";
  info.duration = plan.durationSeconds;
  info.metadata = metadata;

  info.tracks = plan.tracks.map((track) => {
    const text = new media.Track(track.trackId, "TEXT");

    text.trackContentId = track.url;
    text.trackContentType = "text/vtt";
    text.subtype = "SUBTITLES";
    text.name = track.name;
    text.language = track.language;

    return text;
  });

  if (plan.hls) {
    info.hlsSegmentFormat = "fmp4";
    info.hlsVideoSegmentFormat = "fmp4";
  }

  const request = new media.LoadRequest(info);

  request.autoplay = autoplay;
  request.currentTime = plan.startSeconds;
  request.activeTrackIds = [...plan.activeTrackIds];

  return request;
};

/** The page's quality and burned-in subtitle as one comparable value. */
const choicesKey = (controller: PlaybackController): string => {
  const { burnInSubtitle } = controller.streamChoices();

  return `${controller.getSnapshot().quality} ${Option.getOrElse(burnInSubtitle, () => "")}`;
};

/** Combines rollback records when multiple choice changes queue before a reload starts. */
const mergeHandedOffRevert = (
  previous: HandedOffRevert | null,
  next: HandedOffRevert | null,
): HandedOffRevert | null => {
  if (next === null) return previous;

  if (previous === null) return next;

  const sameBurnTarget = next.nextBurnIn === previous.nextBurnIn;

  return {
    subtitleBefore: previous.subtitleBefore,
    delayBefore: previous.delayBefore ?? next.delayBefore,
    burnError: next.burnError ?? (sameBurnTarget ? previous.burnError : null),
    nextBurnIn: next.nextBurnIn,
  };
};

/** A stream for the receiver and the credential its URLs carry. */
interface ReceiverStream {
  readonly playback: Playback.Playback;
  readonly credential: string;
}

/** Release the encoder on disconnect even when the pending request never answers. */
const stopOnAbort = (playback: Playback.Playback, signal: AbortSignal): (() => void) => {
  const stop = (): void => Playback.stopNow(playback);

  signal.addEventListener("abort", stop, { once: true });

  return () => signal.removeEventListener("abort", stop);
};

/**
 * Negotiates a stream of `started` for the receiver at `positionMs` and has the media server lend
 * the credential its URLs carry. Answers the first failure, or null when a call failed
 * unexpectedly.
 */
const receiverStream = async (
  started: Playback.Playback["started"],
  controller: PlaybackController,
  positionMs: number,
  audioStreamIndex: number | null,
  sessionEnd: AbortSignal,
): Promise<Result.Result<ReceiverStream, PlaybackCallError> | null> => {
  const negotiated = await runSdk(
    Playback.negotiate(
      started,
      CAST_CAPABILITIES,
      Milliseconds.make(Math.max(0, positionMs)),
      Option.fromNullishOr(audioStreamIndex),
      controller.streamChoices(),
    ),
  );

  if (negotiated === null) return null;

  if (Result.isFailure(negotiated)) return Result.fail(negotiated.failure);

  const playback = { started, stream: negotiated.success };

  if (sessionEnd.aborted) {
    Playback.stopNow(playback);

    return null;
  }

  const lent = await runSdk(Playback.lendToReceiver(started)).finally(
    stopOnAbort(playback, sessionEnd),
  );

  if (lent === null || Result.isFailure(lent)) {
    Playback.stopNow(playback);

    return lent === null ? null : Result.fail(lent.failure);
  }

  return Result.succeed({
    playback,
    credential: Redacted.value(lent.success),
  });
};

/** A cast of one start. Create it with `start`, end it with `stop`. */
export class CastPlayback {
  readonly player: CastPlayer;
  readonly #sdk: CastSdk;
  readonly #session: CastSession;
  readonly #controller: PlaybackController;
  readonly #item: CastItem;
  readonly #onLost: (message: string) => void;
  readonly #onTaken: (message: string) => void;
  #receiver: ReceiverStream;
  /** Where the receiver's current HLS generation starts. */
  #generationStartMs: number;
  #plan: CastLoadPlan;
  #subtitleId: string | null;
  #loadedSubtitleId: string | null;
  #audioStreamIndex: number | null;
  /** The page's quality and burned-in subtitle the receiver's stream was asked with. */
  #choices: string;
  #loadedQuality: QualityChoice;
  #queuedRevert: HandedOffRevert | null = null;
  #queuedRevertOnRefusal = false;
  #retryRevert: HandedOffRevert | null = null;
  #retryRevertOnRefusal = false;
  #reverting = false;
  /**
   * The stream changes asked for (reloads, and seeks the media server moves), run one at a time:
   * the media server keeps only the newest stream of a start, so two at once could leave the
   * receiver on one already replaced.
   */
  #changes: Promise<void> = Promise.resolve();
  #changesPending = 0;
  /** Counts the reloads asked for; one that a later reload will redo skips itself. */
  #reloadTicket = 0;
  /**
   * The number of the newest load on the receiver, the first being the one `start` made; what an
   * older one says changes nothing.
   */
  #load = FIRST_LOAD;
  /** Aborted by the caller once this cast's session ends or another replaces it. */
  readonly #sessionEnd: AbortSignal;
  /** A load on the receiver has not answered yet; the media before it says nothing meanwhile. */
  #loading = false;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #unsubscribe: () => void = () => undefined;
  #stopped = false;

  private constructor(
    sdk: CastSdk,
    session: CastSession,
    controller: PlaybackController,
    item: CastItem,
    playing: {
      readonly receiver: ReceiverStream;
      readonly plan: CastLoadPlan;
      readonly audioStreamIndex: number | null;
      readonly subtitleId: string | null;
      readonly choices: string;
      readonly quality: QualityChoice;
      readonly autoplay: boolean;
    },
    onLost: (message: string) => void,
    onTaken: (message: string) => void,
    sessionEnd: AbortSignal,
  ) {
    this.#sdk = sdk;
    this.#session = session;
    this.#sessionEnd = sessionEnd;
    this.#controller = controller;
    this.#item = item;
    this.#receiver = playing.receiver;
    this.#plan = playing.plan;
    this.#generationStartMs = playing.plan.startSeconds * 1000;
    this.#onLost = onLost;
    this.#onTaken = onTaken;

    this.#subtitleId = playing.subtitleId;
    this.#loadedSubtitleId = playing.subtitleId;
    this.#audioStreamIndex = playing.audioStreamIndex;
    this.#choices = playing.choices;
    this.#loadedQuality = playing.quality;
    this.player = new CastPlayer(
      sdk.framework,
      playing.plan.contentUrl,
      (positionMs, signal) => this.#moveTo(positionMs, signal),
      // The media an older load left on the receiver ends or fails as the newest replaces it.
      () => (this.#loading ? null : (session.getMediaSession()?.idleReason ?? null)),
      () => {
        if (!this.#stopped && !this.#loading) this.#onLost(LOST.failed);
      },
      () => {
        if (this.#stopped) return;
        this.#end(true, false);
        this.#onTaken(LOST.taken);
      },
      { positionMs: this.#generationStartMs, paused: !playing.autoplay },
    );
  }

  /** The device's name, as the cast menu shows it. */
  get deviceName(): string {
    return this.#session.getCastDevice().friendlyName;
  }

  /**
   * Negotiates a stream for the device in `session` at the page's position, loads it there with a
   * receiver credential, and hands the start to it. The media server keeps one stream per start,
   * so the receiver's stream replaces the page's, and the page waits (`handOff`) until the cast ends.
   * `onLost` hears when the cast can no longer go on, so the caller ends it; `onTaken` hears that
   * another sender's media took the receiver, after the page took the start back paused. The
   * caller aborts `sessionEnd` once the session ends or another replaces it: a cast whose first load
   * is answered after that neither plays through the page nor reports, and the caller stops it.
   */
  static async start(
    sdk: CastSdk,
    session: CastSession,
    controller: PlaybackController,
    item: CastItem,
    onLost: (message: string) => void,
    onTaken: (message: string) => void,
    sessionEnd: AbortSignal,
  ): Promise<Result.Result<CastPlayback, CastFailure>> {
    const snapshot = controller.getSnapshot();
    const { started, stream, audioStreamIndex, subtitleId } = snapshot;
    const choices = choicesKey(controller);

    if (started === null || stream === null) return Result.fail("not-ready");

    // The controller's view, not the element's: a stream still attaching reads 0 and paused.
    const positionMs = controller.positionMs();
    const playing = controller.playing();

    // The receiver's stream will replace the page's, so the page lets go first.
    controller.output.switchTo(heldPlayer(positionMs, !playing));
    controller.handOff();

    const resumeOnPage = (failure: CastFailure): Result.Result<CastPlayback, CastFailure> => {
      if (!sessionEnd.aborted) {
        controller.output.switchTo(controller.player);
        controller.takeBack(positionMs, playing);
      }

      return Result.fail(failure);
    };

    const first = await receiverStream(
      started,
      controller,
      positionMs,
      audioStreamIndex,
      sessionEnd,
    );

    // A start that sat paused past its ticket's expiry, or whose session the server lost, takes a
    // new start, as one that expires mid-cast does.
    const renewed =
      !sessionEnd.aborted &&
      first !== null &&
      Result.isFailure(first) &&
      needsNewStart(first.failure)
        ? await controller.startHandedOff()
        : null;

    const receiver =
      renewed === null
        ? first
        : await receiverStream(renewed, controller, positionMs, audioStreamIndex, sessionEnd);

    if (receiver === null || Result.isFailure(receiver)) return resumeOnPage("unsupported");

    if (sessionEnd.aborted) {
      void runSdk(Playback.stop(receiver.success.playback));

      return Result.fail("load-failed");
    }

    const plan = castLoadPlan(
      receiver.success.playback.stream,
      item,
      snapshot.subtitleId,
      positionMs / 1000,
      receiver.success.credential,
    );

    const failure = await session
      .loadMedia(loadRequest(sdk, plan, playing))
      .catch(() => "load-failed")
      .finally(stopOnAbort(receiver.success.playback, sessionEnd));

    if (failure !== undefined) {
      void runSdk(Playback.stop(receiver.success.playback));

      return resumeOnPage("load-failed");
    }

    const cast = new CastPlayback(
      sdk,
      session,
      controller,
      item,
      {
        receiver: receiver.success,
        plan,
        audioStreamIndex,
        subtitleId,
        choices,
        quality: snapshot.quality,
        autoplay: playing,
      },
      onLost,
      onTaken,
      sessionEnd,
    );

    if (cast.#current(FIRST_LOAD)) {
      controller.output.switchTo(cast.player);
      cast.#unsubscribe = controller.subscribe(cast.#onSnapshot);
      cast.#onSnapshot();
    }

    cast.#report(FIRST_LOAD, receiver.success.playback.stream);

    return Result.succeed(cast);
  }

  /** Whether load `load` is this cast's newest and its session is in force. */
  #current(load: number): boolean {
    return load === this.#load && !this.#stopped && !this.#sessionEnd.aborted;
  }

  /**
   * Tells stream info that the receiver plays `stream`, which load `load` put there and the
   * receiver took: the only way a stream reaches it, and only while that load is `#current`.
   */
  #report(load: number, stream: NegotiateResponse): void {
    if (this.#current(load)) this.#controller.playsElsewhere(stream);
  }

  /**
   * A replacement stream carries its own subtitle choice. Editing the outgoing stream could
   * briefly show a text track over a burned-in subtitle.
   */
  readonly #onSnapshot = (): void => {
    const { subtitleId, audioStreamIndex } = this.#controller.getSnapshot();

    if (this.#stopped || this.#reverting) return;

    const subtitleChanged = subtitleId !== this.#subtitleId;
    const choices = choicesKey(this.#controller);

    this.#subtitleId = subtitleId;

    if (audioStreamIndex !== this.#audioStreamIndex || choices !== this.#choices) {
      this.#audioStreamIndex = audioStreamIndex;
      this.#choices = choices;
      this.#queuedRevert = mergeHandedOffRevert(
        this.#queuedRevert,
        this.#controller.takeHandedOffRevert(),
      );
      void this.#reload(true);
    } else if (subtitleChanged) {
      this.#showSubtitle(subtitleId);
    }
  };

  #showSubtitle(subtitleId: string | null): void {
    this.#loadedSubtitleId = subtitleId;
    const media = this.#session.getMediaSession();
    const ids = castTrackIds(this.#plan.tracks, subtitleId);

    media?.editTracksInfo(
      new this.#sdk.cast.media.EditTracksInfoRequest([...ids]),
      () => undefined,
      () => undefined,
    );
  }

  /** Whether the cast ended: a method, so TypeScript does not keep a check before an await. */
  #ended(): boolean {
    return this.#stopped;
  }

  /** Runs `change` after every stream change asked for before it. */
  #serially(change: () => Promise<void>): Promise<void> {
    this.#changesPending += 1;

    const run = this.#changes.then(change).finally(() => {
      this.#changesPending -= 1;
    });

    this.#changes = run.catch(() => undefined);

    return run;
  }

  /**
   * Negotiates the receiver's stream again where it is (another audio track, quality, or picture
   * subtitle) and loads it, once the stream changes before it ran.
   */
  #reload(revertOnRefusal = false): Promise<void> {
    clearTimeout(this.#retryTimer);

    const shouldRevert = revertOnRefusal || this.#retryRevertOnRefusal;

    if (shouldRevert) this.#queuedRevertOnRefusal = true;

    if (this.#retryRevert !== null) {
      this.#queuedRevert = mergeHandedOffRevert(this.#retryRevert, this.#queuedRevert);
    }

    this.#retryRevert = null;
    this.#retryRevertOnRefusal = false;

    const ticket = ++this.#reloadTicket;

    return this.#serially(async () => {
      if (!this.#stopped && ticket === this.#reloadTicket) {
        await this.#renegotiate(this.player.positionMs(), false, shouldRevert, ticket);
      }
    });
  }

  /**
   * Negotiates the receiver's stream again at `positionMs` and loads it, keeping play or pause.
   * A ticket that expired, or a session the server lost, takes a new start first. When a viewer
   * choice change is refused (`isUnhonoured`), the controller reverts only the fields still
   * matching the refused request back to the stream playing on the receiver without ending the
   * cast. While the media server cannot answer it tries again every half minute; a start that can
   * no longer play ends the cast. Runs as a stream change.
   */
  async #renegotiate(
    positionMs: number,
    newStart = false,
    revertOnRefusal = false,
    ticket?: number,
    carriedRevert: HandedOffRevert | null = null,
  ): Promise<void> {
    clearTimeout(this.#retryTimer);

    const started = newStart
      ? await this.#controller.startHandedOff()
      : this.#receiver.playback.started;

    if (this.#stopped) return;

    if (started === null) {
      this.#onLost(LOST.ended);

      return;
    }

    // Supersede any reload queued before this negotiation reads the latest choices.
    const effectiveTicket =
      ticket === undefined || ticket !== this.#reloadTicket ? ++this.#reloadTicket : ticket;

    const shouldRevert =
      revertOnRefusal || this.#retryRevertOnRefusal || this.#queuedRevertOnRefusal;

    const revert = shouldRevert
      ? mergeHandedOffRevert(
          mergeHandedOffRevert(carriedRevert, this.#retryRevert),
          this.#queuedRevert,
        )
      : null;

    if (shouldRevert) {
      this.#queuedRevert = null;
      this.#queuedRevertOnRefusal = false;
      this.#retryRevert = null;
      this.#retryRevertOnRefusal = false;
    }

    const requestedSnapshot = this.#controller.getSnapshot();
    const requestedQuality = requestedSnapshot.quality;
    const requestedAudio = requestedSnapshot.audioStreamIndex;

    const requestedBurnIn =
      Option.getOrUndefined(this.#controller.streamChoices().burnInSubtitle) ?? null;

    const renewed = await receiverStream(
      started,
      this.#controller,
      positionMs,
      requestedAudio,
      this.#sessionEnd,
    );

    if (this.#ended()) {
      if (renewed !== null && Result.isSuccess(renewed)) {
        void runSdk(Playback.stop(renewed.success.playback));
      }

      return;
    }

    if (renewed !== null && Result.isFailure(renewed) && !newStart) {
      if (needsNewStart(renewed.failure)) {
        await this.#renegotiate(positionMs, true, shouldRevert, effectiveTicket, revert);

        return;
      }
    }

    if (
      renewed !== null &&
      Result.isFailure(renewed) &&
      shouldRevert &&
      isUnhonoured(renewed.failure)
    ) {
      if (effectiveTicket === this.#reloadTicket) {
        clearTimeout(this.#retryTimer);
        this.#retryRevert = null;
        this.#retryRevertOnRefusal = false;
      }

      this.#reverting = true;

      try {
        this.#controller.revertHandedOffChoices(
          this.#receiver.playback.stream,
          this.#loadedQuality,
          {
            quality: requestedQuality,
            audioStreamIndex: requestedAudio,
            burnIn: requestedBurnIn,
            revert,
          },
        );
      } finally {
        this.#reverting = false;
      }

      const reverted = this.#controller.getSnapshot();
      const subtitleChanged = reverted.subtitleId !== this.#loadedSubtitleId;

      this.#audioStreamIndex = reverted.audioStreamIndex;
      this.#choices = choicesKey(this.#controller);
      this.#subtitleId = reverted.subtitleId;

      if (subtitleChanged) this.#showSubtitle(reverted.subtitleId);

      return;
    }

    if (renewed === null || Result.isFailure(renewed)) {
      if (renewed !== null && !mayPass(renewed.failure)) {
        this.#onLost(LOST.ended);

        return;
      }

      if (effectiveTicket !== this.#reloadTicket) {
        if (shouldRevert) this.#queuedRevertOnRefusal = true;

        if (revert !== null) this.#queuedRevert = mergeHandedOffRevert(revert, this.#queuedRevert);

        return;
      }

      clearTimeout(this.#retryTimer);
      this.#retryRevertOnRefusal = shouldRevert;
      this.#retryRevert = revert;
      this.#retryTimer = setTimeout(() => {
        if (!this.#stopped && effectiveTicket === this.#reloadTicket) {
          void this.#reload(this.#retryRevertOnRefusal);
        }
      }, RETRY_MS);

      return;
    }

    if (effectiveTicket === this.#reloadTicket) {
      clearTimeout(this.#retryTimer);
      this.#retryRevert = null;
      this.#retryRevertOnRefusal = false;
    }

    this.#loadedQuality = requestedQuality;
    this.#receiver = renewed.success;
    await this.#loadAt(positionMs);
  }

  /**
   * Loads the current stream on the receiver at `positionMs`, keeping play or pause, and reports
   * it once the receiver takes it. A receiver that refuses it ends the cast, unless a newer load
   * replaced it meanwhile.
   */
  async #loadAt(positionMs: number): Promise<void> {
    const load = ++this.#load;
    const { stream } = this.#receiver.playback;
    const subtitleId = this.#subtitleId;

    this.#plan = castLoadPlan(
      stream,
      this.#item,
      subtitleId,
      positionMs / 1000,
      this.#receiver.credential,
    );
    this.#generationStartMs = positionMs;
    this.#loading = true;
    this.player.expect(this.#plan.contentUrl);

    const failure = await this.#session
      .loadMedia(loadRequest(this.#sdk, this.#plan, !this.player.isPaused()))
      .catch(() => "load-failed");

    if (load !== this.#load) return;
    this.#loading = false;

    if (failure === undefined) {
      this.#loadedSubtitleId = subtitleId;
      this.#report(load, stream);

      if (
        this.#current(load) &&
        this.#subtitleId !== subtitleId &&
        stream.burnedInSubtitle === undefined
      ) {
        this.#showSubtitle(this.#subtitleId);
      }
    } else if (!this.#stopped) {
      this.#onLost(LOST.refused);
    }
  }

  /**
   * Whether the receiver can seek to `positionMs` itself: a direct file, or a produced position
   * (from the generation's start to a little past where the TV is).
   */
  #inPlace(positionMs: number): boolean {
    return (
      this.#receiver.playback.stream.streamId === undefined ||
      (positionMs >= this.#generationStartMs &&
        positionMs <= this.player.receiverPositionMs() + IN_PLACE_AHEAD_MS)
    );
  }

  /**
   * Moves the receiver to `positionMs`: on the receiver itself where it can, else through the media
   * server, which starts a new generation there for the receiver to load. A move waits for the
   * stream changes asked for before it, and one a newer seek replaced does not start.
   */
  #moveTo(positionMs: number, signal: AbortSignal): Promise<void> {
    if (this.#changesPending === 0 && this.#inPlace(positionMs)) {
      this.player.seekInPlace(positionMs);

      return Promise.resolve();
    }

    return this.#serially(async () => {
      // A newer seek replaced this one, or the cast ended (which aborts every move).
      if (signal.aborted) return;

      if (this.#inPlace(positionMs)) {
        this.player.seekInPlace(positionMs);

        return;
      }

      const { playback } = this.#receiver;
      const moved = await runSdk(Playback.seekStream(playback, Milliseconds.make(positionMs)));

      // Once the media server moved the stream the receiver follows it, even for a seek replaced
      // meanwhile: the old generation is gone, and the newer seek runs next.
      if (this.#stopped) return;

      if (moved === null || Result.isFailure(moved)) {
        // Any failure renegotiates there, which retries or ends the cast as the failure calls for.
        await this.#renegotiate(positionMs);

        return;
      }

      const next = Option.getOrUndefined(moved.success);

      if (next === undefined || next.generation === playback.stream.generation) {
        this.player.seekInPlace(positionMs);

        return;
      }

      this.#receiver = { ...this.#receiver, playback: Playback.inGeneration(playback, next) };
      await this.#loadAt(positionMs);
    });
  }

  /**
   * Ends the cast on the page's side and stops the receiver's stream. With `resume` (the device
   * disconnected), the page takes the start back where the TV was. Without it (the player is
   * closing), the start's output stays on the receiver's last position, so the last report says
   * where the TV stopped. The cast session itself is the caller's to end.
   */
  stop(resume: boolean): void {
    this.#end(resume, !this.player.isPaused());
  }

  /** Ends the cast as `stop` does; with `resume`, the page takes the start back, `playing` or not. */
  #end(resume: boolean, playing: boolean): void {
    if (this.#stopped) return;
    this.#stopped = true;

    const positionMs = this.player.positionMs();

    clearTimeout(this.#retryTimer);
    this.#unsubscribe();
    this.player.dispose();
    void runSdk(Playback.stop(this.#receiver.playback));

    if (!resume) return;
    this.#controller.output.switchTo(this.#controller.player);
    this.#controller.takeBack(positionMs, playing);
  }
}
