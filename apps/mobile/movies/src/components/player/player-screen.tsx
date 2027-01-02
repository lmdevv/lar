import { ViewerAction } from "@lar-media/contracts/diagnostics";
import { SegmentSkips, skipOffer } from "@lar-media/contracts/segment-skips";
import { useSegmentJump } from "@lar-media/sdk/react/segment-jump";
import { segmentLabel, visibleCreditsAt, visibleSegment } from "@lar-media/contracts/segments";
import { Playback, PlayerDiagnostics } from "@lar-media/sdk/effect";
import { useFirstRows } from "@lar-media/mobile-core/pages";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import * as Brightness from "expo-brightness";
import * as Device from "expo-device";
import { useKeepAwake } from "expo-keep-awake";
import * as Network from "expo-network";
import { router } from "expo-router";
import { VideoView, createVideoPlayer } from "expo-video";
import type { VideoMetadata } from "expo-video";
import { LockKeyhole } from "lucide-react-native";
import { Result } from "effect";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { AppState, Pressable, StyleSheet, View } from "react-native";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { SafeAreaProvider } from "react-native-safe-area-context";

import { useDownloadSession } from "@/components/downloads/use-download-session";
import { SubtitleSearch } from "@/components/subtitle-search";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Image } from "@/components/ui/image";
import { Text } from "@/components/ui/text";
import { artworkUrl } from "@lar-media/movies-core/artwork";
import { asEpisodeId, asMediaFileId, asTitleId } from "@lar-media/movies-core/catalog";
import type { EpisodeId, PlayerEpisode } from "@lar-media/movies-core/catalog";
import { downloadedSeason, downloadFor, readyDownloadOf } from "@/lib/downloads/model";
import { IOS_CAPABILITIES } from "@lar-media/movies-core/player/capabilities";
import { screenShowsHdr } from "@lar-media/movies-core/player/hdr-screen";
import { NEXT_COUNTDOWN, episodeLine, inCredits } from "@lar-media/movies-core/player/next-episode";
import { DATA_SAVER_QUALITY, mobileDataStep } from "@lar-media/movies-core/player/mobile-data";
import type { Connection, MobileDataStep } from "@lar-media/movies-core/player/mobile-data";
import { canWatchTogether, startArgs } from "@lar-media/movies-core/player/play-session";
import type { StartArgs } from "@lar-media/movies-core/player/play-session";
import { PlaybackStep, PlaybackStop } from "@lar-media/movies-core/player/policy";
import { preferredTracks } from "@lar-media/movies-core/player/preferred-tracks";
import { drawnSubtitleUrl } from "@lar-media/movies-core/player/subtitle-cues";
import type { QualityChoice } from "@lar-media/movies-core/player/quality";
import { chapterRows, scrubTileAt } from "@lar-media/movies-core/player/scrubbing";
import type { ScrubTile } from "@lar-media/movies-core/player/scrubbing";
import type { VideoState } from "@lar-media/movies-core/player/video-port";
import { episodeParams } from "@/lib/routes";
import type { WatchParams } from "@/lib/routes";
import { SessionPanel } from "@/components/together/session-panel";
import { useSessionFollow, useSessionPlayer } from "@/components/together/use-session-player";
import type { SessionStop } from "@/components/together/use-session-player";
import type { FollowerPlayer } from "@lar-media/contracts/follower";
import { sessionSkip } from "@lar-media/contracts/session-next";
import {
  formatSleepTimeLeft,
  sleepHoldsAutoplay,
  sleepLetsScreenOff,
  sleepPausesPlayback,
  sleepTimerRuns,
} from "@lar-media/contracts/sleep-timer";
import { usePerson } from "@/session/me";
import { NO_HOLD, itemOf } from "@/lib/together/session";
import type { CarriedHold } from "@/lib/together/session";
import { useServer } from "@/session/connection";
import { useDownloads } from "@/session/downloads";
import { useMediaServer } from "@/session/media-server";
import { useOffline } from "@/session/offline";
import { usePreferences } from "@/session/preferences";

import { NextEpisodeCard } from "./next-episode-card";
import {
  PlaySource,
  PlayerController,
  PlayerPhase,
} from "@lar-media/movies-core/player/playback-controller";
import type { PlayerSnapshot } from "@lar-media/movies-core/player/playback-controller";
import { PlayerControls, SegmentButton, TransportSpinner } from "./player-controls";
import type { MoreItem } from "./player-controls";
import {
  AudioSubtitlesPanel,
  SubtitleAppearancePanel,
  SubtitleTimingOverlay,
  ChaptersPanel,
  EpisodesPanel,
  ProblemPanel,
  QualityPanel,
  SpeedPanel,
  StillWatchingPanel,
} from "./player-panels";
import { speedLabel } from "@lar-media/movies-core/player/speed";
import { SleepTimerPanel } from "./sleep-timer";
import { Spinner } from "./spinner";
import { SubtitleOverlay } from "./subtitle-overlay";
import { transportOf } from "@lar-media/movies-core/player/transport";
import { usePlayStart } from "./use-play-start";
import { useSeasonEpisodes } from "./use-season-episodes";
import type { SleepTimerControl } from "@lar-media/movies-core/player/use-sleep-timer";
import type { StillWatchingControl } from "@lar-media/movies-core/player/use-still-watching";

const CONTROLS_HIDE_MS = 4_000;

const UNLOCK_HINT_MS = 3_000;

type Panel =
  | "audio"
  | "appearance"
  | "timing"
  | "quality"
  | "speed"
  | "episodes"
  | "chapters"
  | "session"
  | "sleep";

interface WatchControls {
  readonly locked: boolean;
  readonly setLocked: (locked: boolean) => void;
  readonly continued: boolean;
  readonly onContinue: (episodeId: EpisodeId | null) => void;
}

interface Attempt {
  readonly key: number;
  readonly startAtMs: number | null;
  readonly failures: number;
  /** The play intent the attempt's startup counts from, in milliseconds since the epoch. */
  readonly intentAt: number | null;
  /** Whether the attempt plays once its stream loads, or stays paused there. */
  readonly play: boolean;
}

const IDLE_SNAPSHOT: PlayerSnapshot = {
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

const IDLE_STATE: VideoState = {
  positionSeconds: 0,
  playing: false,
  buffering: false,
  ended: false,
};

const subscribeNothing = (): (() => void) => () => undefined;

const useBrightness = (): readonly [number, (value: number) => void] => {
  const [level, setLevel] = useState(0.5);

  useEffect(() => {
    let original: number | null = null;

    const read = async (): Promise<void> => {
      try {
        const value = await Brightness.getBrightnessAsync();

        original = value;
        setLevel(value);
      } catch {}
    };

    void read();

    return () => {
      if (original !== null) void Brightness.setBrightnessAsync(original).catch(() => undefined);
    };
  }, []);

  const set = useCallback((value: number) => {
    setLevel(value);
    void Brightness.setBrightnessAsync(value).catch(() => undefined);
  }, []);

  return [level, set] as const;
};

interface StartChoices {
  readonly quality: QualityChoice;
  readonly tracks: {
    readonly audioStreamIndex: number | null;
    readonly subtitleId: string | null;
    readonly burnSubtitle?: boolean;
  } | null;
}

type Restart =
  /** `intentAt` when the viewer asked to try again; the attempt's own intent stands otherwise. */
  | { readonly kind: "again"; readonly failed: boolean; readonly intentAt?: number }
  | {
      readonly kind: "at";
      readonly positionMs: number;
      readonly choices: StartChoices;
      readonly intentAt: number | null;
      readonly play: boolean;
    };

interface PlayerSessionProps extends WatchControls {
  readonly skips: SegmentSkips;
  readonly params: WatchParams;
  readonly attempt: Attempt;
  readonly onRestart: (restart: Restart) => void;
  readonly choices: StartChoices;
  readonly data: MobileDataGate;
  /** The screen's stall hold, which outlives each attempt so the next one plays the session on. */
  readonly carriedRef: RefObject<CarriedHold>;
  /** The watch screen's sleep timer, which outlives each episode's player. */
  readonly sleepTimer: SleepTimerControl;
  /** The watch screen's count of autoplay's jumps since the last touch; it outlives each player. */
  readonly stillWatching: StillWatchingControl;
}

/** What `params` asks `movies.play.start` for. */
const startArgsOf = (params: WatchParams): StartArgs =>
  startArgs(
    {
      titleId: asTitleId(params.titleId),
      episodeId: params.episodeId === undefined ? null : asEpisodeId(params.episodeId),
    },
    params.fileId === undefined ? null : asMediaFileId(params.fileId),
    IOS_CAPABILITIES,
  );

const MISSING_DOWNLOAD = PlaybackStep.Stop({ stop: PlaybackStop.Missing() });

/**
 * The viewer's touches on the player, counted, and the touch the controls were last hidden after.
 * The controls show while a touch came after that one.
 */
interface Touches {
  readonly touch: number;
  readonly hiddenAfter: number | null;
}

/** Keeps the screen on for as long as it is mounted. */
function ScreenAwake() {
  useKeepAwake();

  return null;
}

function PlayerSession({
  params,
  locked,
  setLocked,
  continued,
  onContinue,
  skips,
  attempt,
  onRestart,
  choices,
  data,
  carriedRef,
  sleepTimer,
  stillWatching,
}: PlayerSessionProps) {
  const platform = usePlatform();
  const mediaServer = useMediaServer();
  const startQuality = choices.quality;
  const startTracks = choices.tracks;
  const { mediaUrl } = useServer();
  const preferences = usePreferences();
  const [startPreferences] = useState(preferences);
  const download = params.download ?? null;
  const allowed = download !== null || data.step === "play";
  const qualityOverride = useRef<QualityChoice | null>(null);

  const networkHold = useRef<{
    readonly positionMs: number;
    readonly play: boolean;
    readonly quality: QualityChoice;
    readonly tracks: NonNullable<StartChoices["tracks"]>;
    readonly episodeId: EpisodeId | null;
  } | null>(null);

  const [controller, setController] = useState<PlayerController | null>(null);
  const restart = useRef(onRestart);
  const attemptIntent = useRef(attempt.intentAt);
  const attemptPlay = useRef(attempt.play);
  const inSessionNow = useRef(false);
  const refusesPlayNow = useRef(false);
  const titleId = asTitleId(params.titleId);
  const [args] = useState(() => (download === null ? startArgsOf(params) : null));

  useEffect(() => {
    restart.current = onRestart;
  }, [onRestart]);

  useEffect(() => {
    attemptIntent.current = attempt.intentAt;
  }, [attempt.intentAt]);

  useEffect(() => {
    qualityOverride.current = data.saveData ? DATA_SAVER_QUALITY : null;
  }, [data.saveData]);

  useEffect(() => {
    if (!allowed) return undefined;

    const created = new PlayerController({
      createVideo: createVideoPlayer,
      services: {
        report: platform.movies.play.report,
        sendDiagnostics: mediaServer.reportClientEvents,
      },
      onNewSession: (positionMs, intentAt, play) => {
        const ended = created.getSnapshot();

        restart.current({
          kind: "at",
          positionMs,
          intentAt,
          play,
          choices: {
            quality: ended.quality,
            tracks: {
              audioStreamIndex: ended.audioStreamIndex,
              subtitleId: ended.subtitleId,
              burnSubtitle: ended.subtitleDelivery === "burn",
            },
          },
        });
      },
      quality: networkHold.current?.quality ?? startQuality,
      qualityOverride: () => qualityOverride.current,
      intentAt: attemptIntent.current,
      play: networkHold.current?.play ?? attemptPlay.current,
      session: () => inSessionNow.current,
      refusesPlay: () => refusesPlayNow.current,
      // The app may already be away when the player opens; a start then opens no stream.
      background: AppState.currentState === "background",
      hdrScreen: screenShowsHdr(),
      deviceModel: Device.modelId,
    });

    setController(created);

    return () => {
      const current = created.getSnapshot();

      if (current.playback !== null) {
        networkHold.current = {
          positionMs: created.port.positionMs(),
          play: created.port.wantsToPlay(),
          quality: current.quality,
          tracks: {
            audioStreamIndex: current.audioStreamIndex,
            subtitleId: current.subtitleId,
            burnSubtitle: current.subtitleDelivery === "burn",
          },
          episodeId:
            current.playback.started.episode === null
              ? null
              : asEpisodeId(current.playback.started.episode.id),
        };
      }

      created.dispose();
      setController(null);
    };
  }, [allowed, platform, mediaServer, startQuality]);

  useEffect(() => {
    if (controller === null) return undefined;

    const subscription = AppState.addEventListener("change", (status) => {
      controller.appStateChanged(status);
    });

    return () => subscription.remove();
  }, [controller]);

  const online = usePlayStart(allowed ? args : null);
  const playStart = online.status === "started" ? online.play.start : null;

  const segments = useMemo(
    () => playStart?.file.segments?.filter(visibleSegment) ?? [],
    [playStart],
  );

  const offline = useDownloadSession(download, controller?.port ?? null);

  let startStep: PlaybackStep | null = null;

  if (download === null) {
    startStep = online.status === "failed" ? online.step : null;
  } else if (offline !== null && Result.isFailure(offline)) {
    startStep = MISSING_DOWNLOAD;
  }

  const retryable =
    startStep !== null &&
    !PlaybackStep.$is("Stop")(startStep) &&
    attempt.failures < Playback.MAX_RECOVERIES;

  useEffect(() => {
    if (startStep === null || !retryable) return undefined;

    const afterMs = PlaybackStep.$is("Renegotiate")(startStep) ? startStep.afterMs : 0;
    const timer = setTimeout(() => restart.current({ kind: "again", failed: true }), afterMs);

    return () => clearTimeout(timer);
  }, [startStep, retryable]);

  const snapshot = useSyncExternalStore(
    controller?.subscribe ?? subscribeNothing,
    () => controller?.getSnapshot() ?? IDLE_SNAPSHOT,
  );

  const media = useSyncExternalStore(
    controller?.port.subscribeState ?? subscribeNothing,
    () => controller?.port.getState() ?? IDLE_STATE,
  );

  const detail = usePlatformQuery(platform.movies.titles.get, { titleId });
  const title = detail.status === "success" ? detail.data : null;
  const started = snapshot.playback?.started ?? null;
  const episode = started?.episode ?? null;

  const { engine, snapshot: downloads } = useDownloads();

  const currentDownload =
    download === null || downloads === null ? undefined : downloadFor(downloads.store, download);

  const offlineMode = useOffline() !== null;
  const seasonEpisodes = useSeasonEpisodes(titleId, episode?.seasonNumber ?? null);

  const localSeason = useMemo(
    () =>
      downloads === null || currentDownload === undefined || !offlineMode
        ? null
        : downloadedSeason(downloads.store, currentDownload),
    [downloads, currentDownload, offlineMode],
  );

  const startedEpisode =
    episode === null ? (networkHold.current?.episodeId ?? null) : asEpisodeId(episode.id);

  const routeEpisode = params.episodeId === undefined ? null : asEpisodeId(params.episodeId);

  const watching = useMemo(
    () => ({ titleId, episodeId: startedEpisode ?? routeEpisode }),
    [titleId, startedEpisode, routeEpisode],
  );

  const playerNow = useRef<FollowerPlayer | null>(null);

  useEffect(() => {
    playerNow.current = controller?.port ?? null;
  }, [controller]);

  const participates = canWatchTogether(
    args,
    online.status === "started" ? online.play.start : null,
  );

  const together = useSessionPlayer(watching, playerNow, {
    follows: participates,
    carriedRef,
  });

  const inSession = participates && together.session !== null;
  const sessionMode = participates ? together.mode : "solo";
  const sessionStart = together.startAt;

  // While the session plays, a guest who paused outside the app's controls may play on with it.
  const refusesPlay =
    inSession && !together.mayControl && together.session.clock.status === "paused";

  useEffect(() => {
    inSessionNow.current = inSession;
    refusesPlayNow.current = refusesPlay;
  }, [inSession, refusesPlay]);

  useEffect(() => {
    if (!allowed || controller === null) return;

    if (download !== null) {
      if (offline !== null && Result.isSuccess(offline)) {
        controller.start(PlaySource.Kept({ playback: offline.success }));
      }

      return;
    }

    if (online.status !== "started" || sessionMode === "loading") return;

    const { started: begun } = online.play;
    const durationMs = begun.file.probe.durationMs;

    const begin = sessionMode === "session" ? sessionStart() : null;

    const atMs =
      begin?.positionMs ??
      networkHold.current?.positionMs ??
      attempt.startAtMs ??
      begun.resumePositionMs;

    controller.start(
      PlaySource.Streamed({
        play: online.play,
        atMs: durationMs > 0 ? Math.min(atMs, durationMs) : atMs,
        audioStreamIndex:
          (networkHold.current?.tracks ?? startTracks)?.audioStreamIndex ??
          preferredTracks(startPreferences, begun.file.probe.audio, []).audioStreamIndex,
      }),
      begin === null ? {} : { play: begin.play },
    );
  }, [
    allowed,
    controller,
    download,
    offline,
    online,
    attempt.startAtMs,
    startTracks,
    startPreferences,
    sessionMode,
    sessionStart,
  ]);

  useEffect(() => {
    if (controller === null || title === null) return;

    const metadata: VideoMetadata = {
      title: episode === null ? (started?.file.extraTitle ?? title.name) : episode.name,
    };

    const artwork = artworkUrl(mediaUrl, title.artwork.backdrop ?? title.artwork.poster, "card");

    if (episode !== null) metadata.artist = title.name;

    if (artwork !== undefined) metadata.artwork = artwork;
    controller.setMetadata(metadata);
  }, [controller, title, episode, mediaUrl, started?.file.extraTitle]);

  const [brightness, setBrightness] = useBrightness();
  const [volume, setVolume] = useState(1);
  const [held, setHeld] = useState(false);
  const [touches, setTouches] = useState<Touches>({ touch: 0, hiddenAfter: null });
  const { touch } = touches;
  const visible = touches.hiddenAfter !== touch;
  const [unlockHint, setUnlockHint] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [creditsDismissed, setCreditsDismissed] = useState(false);

  const hideControls = () => setTouches((current) => ({ ...current, hiddenAfter: current.touch }));

  const poke = useCallback((holding?: boolean) => {
    setTouches((current) => ({ ...current, touch: current.touch + 1 }));

    if (holding !== undefined) setHeld(holding);
  }, []);

  const playing = PlayerPhase.$is("Playing")(snapshot.phase);
  const holding = held || panel !== null;

  useEffect(() => {
    if (!unlockHint) return undefined;

    const timer = setTimeout(() => setUnlockHint(false), UNLOCK_HINT_MS);

    return () => clearTimeout(timer);
  }, [unlockHint]);

  const durationSeconds = (started?.file.probe.durationMs ?? 0) / 1000;
  const stop = startStep !== null && PlaybackStep.$is("Stop")(startStep) ? startStep.stop : null;
  const stopped = PlayerPhase.$is("Stopped")(snapshot.phase) ? snapshot.phase.stop : stop;
  const failedStart = startStep !== null && !retryable && stop === null;

  const transport = transportOf({
    phase: snapshot.phase,
    stopped: stopped !== null || failedStart,
    playing: media.playing,
    buffering: media.buffering,
    recovering: snapshot.recovering,
  });

  // The controls stay up while the video loads, with the spinner in the play button's place.
  const loading = transport?.kind === "loading";

  useEffect(() => {
    if (!visible || holding || loading || !media.playing || !playing) return undefined;

    const timer = setTimeout(
      () => setTouches((current) => ({ ...current, hiddenAfter: touch })),
      CONTROLS_HIDE_MS,
    );

    return () => clearTimeout(timer);
  }, [visible, holding, loading, media.playing, playing, touch]);

  const subtitlesFor = useRef<string | null>(null);

  useEffect(() => {
    const playback = snapshot.playback;

    if (!playing || controller === null || playback === null) return;

    if (subtitlesFor.current === playback.started.sessionId) return;
    subtitlesFor.current = playback.started.sessionId;

    const tracks = networkHold.current?.tracks ?? startTracks;

    const subtitleId =
      tracks === null
        ? preferredTracks(startPreferences, [], playback.stream.subtitles).subtitleId
        : tracks.subtitleId;

    if (subtitleId !== null) {
      controller.selectSubtitle(
        subtitleId,
        tracks?.burnSubtitle === true ? { burnIn: true, record: false } : { record: false },
      );
    }
  }, [playing, controller, snapshot.playback, startPreferences, startTracks]);

  const itemId =
    inSession || started?.file.extraTitle !== undefined ? undefined : params.playlistItem;

  const following = useFirstRows(
    platform.movies.playlists.following,
    itemId === undefined ? "skip" : (paginationOpts) => ({ itemId, paginationOpts }),
    1,
    5,
  );

  const nextEpisode = usePlatformQuery(
    platform.movies.titles.nextEpisode,
    ...(episode === null || (itemId !== undefined && !preferences.skipIntros)
      ? (["skip"] as const)
      : ([{ episodeId: asEpisodeId(episode.id) }] as const)),
  );

  const serverNext = nextEpisode.status === "success" ? nextEpisode.data : null;
  const episodeNext = localSeason === null ? serverNext : localSeason.next;

  const next =
    itemId === undefined
      ? episodeNext
      : following.status === "ready"
        ? (following.rows[0] ?? null)
        : null;

  const nextPending =
    itemId === undefined
      ? episode !== null && localSeason === null && nextEpisode.status === "loading"
      : following.status === "loading" ||
        (following.status === "ready" && next === null && following.next.kind === "loading");

  const follow = useSessionFollow(together, {
    player: allowed && playing && inSession ? (controller?.port ?? null) : null,
    durationMs: durationSeconds > 0 ? durationSeconds * 1000 : null,
    segments,
    nextEpisode: serverNext,
    carriedRef,
  });

  const person = usePerson();
  const sessionCard = follow.nextCard;
  const [closedCard, setClosedCard] = useState<string | null>(null);

  const shownCard =
    !locked && sessionCard !== null && sessionCard.episode.id !== closedCard ? sessionCard : null;

  const credits =
    playing &&
    inCredits({
      positionSeconds: media.positionSeconds,
      durationSeconds,
      playing: media.playing,
      ended: media.ended,
      segments,
    });

  const sleepKey = `${params.titleId}:${params.episodeId ?? ""}`;
  const { report: reportToSleepTimer, cancel: cancelSleepTimer } = sleepTimer;

  const sleepLeftMs =
    durationSeconds > 0
      ? (Math.max(0, durationSeconds - media.positionSeconds) * 1000) / snapshot.rate
      : null;

  const playingForSleep = playing && media.playing;

  useEffect(() => {
    if (playing) {
      reportToSleepTimer({ itemKey: sleepKey, leftMs: sleepLeftMs, playing: playingForSleep });
    }
  }, [reportToSleepTimer, playing, sleepKey, sleepLeftMs, playingForSleep]);

  const sleepPauses = sleepPausesPlayback(sleepTimer.timer);
  const sleepFade = sleepTimer.volume;
  const asking = stillWatching.watching.state === "asking";

  // Pauses as the sleep timer runs out, before the effect below puts the volume back, and pauses
  // the next episode too if the timer ran out while it loaded. Asking whether anyone is still
  // watching pauses too.
  useEffect(() => {
    if (!playingForSleep || controller === null) return;

    if (sleepPauses) {
      controller.recordViewerAction(ViewerAction.cases.Pause.make({ by: "sleep-timer" }));
      controller.port.pause();
    } else if (asking) {
      controller.recordViewerAction(ViewerAction.cases.Pause.make({ by: "still-watching" }));
      controller.port.pause();
    }
  }, [sleepPauses, asking, playingForSleep, controller]);

  // The app's own volume, scaled down while the sleep timer fades the sound.
  useEffect(() => {
    controller?.setVolume(volume * sleepFade);
  }, [controller, volume, sleepFade]);

  // A group session plays for everyone, so a timer on one device has no place in it.
  useEffect(() => {
    if (inSession) cancelSleepTimer();
  }, [inSession, cancelSleepTimer]);

  const jump = useSegmentJump(
    skips,
    controller === null
      ? null
      : {
          positionMs: () => controller.port.positionMs(),
          durationMs: durationSeconds * 1000,
          playing: media.playing,
          ended: media.ended,
          solo: !inSession,
          seek: (positionMs) =>
            inSession
              ? follow.move({ kind: "seek", positionMs })
              : controller.seek(positionMs, { record: false }),
          play: () => void controller.port.play(),
        },
  );

  const positionMs = media.positionSeconds * 1000;
  const onCredits = playing && media.playing && visibleCreditsAt(segments, positionMs);

  const creditsAllowed =
    !jump.canUndo &&
    !creditsDismissed &&
    panel === null &&
    !inSession &&
    !asking &&
    !sleepHoldsAutoplay(sleepTimer.timer, sleepKey);

  const nextReady = creditsAllowed && (credits || onCredits) && next !== null;
  const showNext = !locked && nextReady;
  const showClose = !locked && creditsAllowed && onCredits && next === null && !nextPending;

  const [countdown, setCountdown] = useState<{
    readonly start: number;
    readonly now: number;
  } | null>(null);

  const autoplay = preferences.autoplayNext;
  const counting = nextReady && credits && autoplay;

  useEffect(() => {
    if (!counting) return undefined;

    const start = Date.now();

    const timer = setInterval(
      () => setCountdown({ start, now: Date.now() }),
      NEXT_COUNTDOWN.stepMs / 4,
    );

    return () => {
      clearInterval(timer);
      setCountdown(null);
    };
  }, [counting]);

  const countdownStart = countdown === null ? null : countdown.start;

  const countdownMs =
    countdown === null
      ? NEXT_COUNTDOWN.totalMs
      : NEXT_COUNTDOWN.totalMs - (countdown.now - countdown.start);

  const sessionPlayNow = together.actions.playNow;

  const playEpisode = useCallback(
    (episodeId: EpisodeId) => {
      if (inSession) {
        sessionPlayNow(itemOf({ titleId, episodeId }));

        return;
      }

      const kept =
        download === null || downloads === null
          ? undefined
          : readyDownloadOf(downloads.store, titleId, episodeId);

      onContinue(episodeId === episodeNext?.id ? episodeId : null);
      router.setParams(episodeParams(episodeId, kept?.id));
    },
    [inSession, sessionPlayNow, titleId, download, downloads, episodeNext?.id, onContinue],
  );

  const advance = useCallback(() => {
    if (next === null) return;

    if ("itemId" in next) {
      onContinue(next.video.episodeId === episodeNext?.id ? next.video.episodeId : null);
      router.setParams({
        titleId: next.video.titleId,
        episodeId: next.video.episodeId ?? undefined,
        playlistItem: next.itemId,
        start: "beginning",
        fileId: undefined,
        at: undefined,
        download: undefined,
      });
    } else playEpisode(next.id);
  }, [next, playEpisode, episodeNext?.id, onContinue]);

  const playNext = next === null ? null : advance;

  const nextSkip = sessionSkip({
    mayControl: together.mayControl,
    mayAdd: together.mayAdd,
    queued: follow.queue.length > 0,
    nextPlayable: episodeNext?.available === true,
  });

  const sessionNextAction =
    nextSkip === null ? null : { queued: together.actions.playQueued, episode: playNext }[nextSkip];

  const nextAction = inSession ? sessionNextAction : playNext;

  const { countdownEnded } = stillWatching;

  // The countdown that already ended, as the clock ticks on until the next episode remounts the
  // player.
  const endedCountdown = useRef<number | null>(null);

  // Only the countdown's end is autoplay's jump; the card's Play Next is the viewer's own touch.
  useEffect(() => {
    if (
      counting &&
      countdownStart !== null &&
      countdownMs <= 0 &&
      endedCountdown.current !== countdownStart
    ) {
      endedCountdown.current = countdownStart;

      if (countdownEnded()) {
        controller?.recordViewerAction(ViewerAction.cases.Episode.make({ how: "countdown" }));
        advance();
      }
    }
  }, [counting, countdownStart, countdownMs, advance, countdownEnded, controller]);

  const tileAt = useCallback(
    (seconds: number): ScrubTile | null =>
      started === null ? null : scrubTileAt(started, seconds),
    [started],
  );

  const chapters = useMemo(
    () => (started === null ? [] : chapterRows(started.file.probe.chapters)),
    [started],
  );

  const more: ReadonlyArray<MoreItem> = [
    ...(!participates || (!inSession && (together.mode !== "solo" || together.elsewhere))
      ? []
      : [
          {
            label: inSession ? "Group Session" : "Watch Together",
            systemImage: "person.2",
            onPress: () => (inSession ? setPanel("session") : together.actions.start()),
          } as const,
        ]),
    ...(episode === null || (inSession && !(together.mayControl && together.mayAdd))
      ? []
      : [
          {
            label: "Episodes",
            systemImage: "list.bullet.rectangle",
            onPress: () => setPanel("episodes"),
          } as const,
        ]),
    ...(chapters.length === 0
      ? []
      : [
          {
            label: "Chapters",
            systemImage: "list.number",
            onPress: () => setPanel("chapters"),
          } as const,
        ]),
    ...(download === null
      ? [
          {
            label: "Playback Quality",
            systemImage: "dial.medium",
            onPress: () => setPanel("quality"),
          } as const,
        ]
      : []),
  ];

  const close = useCallback(() => {
    router.back();
  }, []);

  const backdrop =
    title === null
      ? undefined
      : artworkUrl(mediaUrl, title.artwork.backdrop ?? title.artwork.poster, "backdrop");

  const subtitle = snapshot.playback?.stream.subtitles.find(
    (track) => track.id === snapshot.subtitleId,
  );

  const subtitleUrl = drawnSubtitleUrl(snapshot);

  const subtitleSearchFileId =
    download === null && !offlineMode && started !== null && started.file.extraTitle === undefined
      ? asMediaFileId(started.file.id)
      : undefined;

  const subtitleFileQuery = usePlatformQuery(
    platform.movies.files.subtitles,
    ...(subtitleSearchFileId === undefined
      ? (["skip"] as const)
      : ([{ fileId: subtitleSearchFileId }] as const)),
  );

  const canFindSubtitles =
    subtitleSearchFileId !== undefined &&
    subtitleFileQuery.status === "success" &&
    subtitleFileQuery.data.canEdit;

  useEffect(() => {
    if (subtitleUrl === null && (panel === "timing" || panel === "appearance")) {
      setPanel("audio");
    }
  }, [subtitleUrl, panel]);

  const name = started?.file.extraTitle ?? title?.name ?? currentDownload?.titleName ?? "";

  const detailLine = episode === null ? null : episodeLine(episode);

  const port = controller?.port ?? null;

  const seekTo = (seconds: number): void => {
    // Until the stream shows its first frame there is nothing to move.
    if (!playing) return;

    jump.clear();
    const targetMs = Math.min(Math.max(0, seconds), durationSeconds) * 1000;

    if (inSession) {
      if (together.mayControl) {
        controller?.recordViewerAction(PlayerDiagnostics.seekAction(targetMs / 1000));
      }

      follow.move({ kind: "seek", positionMs: targetMs });
    } else controller?.seek(targetMs);
  };

  const stillOf = (item: PlayerEpisode): string | undefined => {
    if (localSeason !== null && downloads !== null) {
      const kept = readyDownloadOf(downloads.store, titleId, item.id);

      return kept === undefined ? undefined : (engine?.artworkUri(kept) ?? undefined);
    }

    return artworkUrl(mediaUrl, item.still ?? title?.artwork.backdrop, "card");
  };

  const togglePlay = () => {
    poke();

    if (!inSession || together.mayControl) {
      controller?.recordViewerAction(
        media.playing
          ? ViewerAction.cases.Pause.make({ by: "viewer" })
          : ViewerAction.cases.Play.make({}),
      );
    }

    if (inSession) follow.move({ kind: media.playing ? "pause" : "play" });
    else if (media.playing) port?.pause();
    else void port?.play();
  };

  const seekFromControls = (seconds: number) => {
    poke();
    seekTo(seconds);
  };

  // Locking hides touch targets without interrupting automatic playback.
  const cardVisible = showNext || showClose || shownCard !== null;
  const covered = locked || cardVisible;

  const canSkip =
    playing &&
    !cardVisible &&
    !holding &&
    !asking &&
    !sleepPauses &&
    !together.starting &&
    together.stopped === null &&
    sessionMode !== "loading" &&
    (!inSession || together.mayControl);

  const offer = skipOffer(segments, positionMs, canSkip && !loading && !media.ended);

  useEffect(() => {
    if (playing) skips.observe(segments, positionMs);
  }, [playing, skips, segments, positionMs]);

  useEffect(() => {
    if (!playing || !offer || jump.canUndo || !media.playing) return;

    if (
      skips.allowsAutomatic(offer, preferences, {
        solo: sessionMode === "solo",
        continued,
        episodeNumber: episode?.episodeNumber,
        recent: playStart?.recentPrevious === true,
      })
    )
      jump.skip(offer);
  });

  const showUndo = !locked && canSkip && !inSession && jump.canUndo;

  if (!allowed) {
    return (
      <MobileDataPanel
        step={data.step}
        following={inSession && !together.hosting}
        onPlay={(saveData) => {
          if (networkHold.current !== null)
            networkHold.current = { ...networkHold.current, play: true };
          attemptIntent.current = Date.now();
          data.allow(saveData);
        }}
      />
    );
  }

  return (
    <View className="flex-1 bg-dark-bg" onTouchStart={stillWatching.acted}>
      {sleepLetsScreenOff(sleepTimer.timer) ? null : <ScreenAwake />}
      <View className="absolute inset-0">
        {snapshot.video === null ? null : (
          <VideoView
            player={snapshot.video}
            style={StyleSheet.absoluteFill}
            contentFit="contain"
            nativeControls={false}
            allowsPictureInPicture
            startsPictureInPictureAutomatically
            onPictureInPictureStart={() => controller?.pictureInPictureChanged(true)}
            onPictureInPictureStop={() => controller?.pictureInPictureChanged(false)}
            onFirstFrameRender={() => controller?.showedFrame()}
          />
        )}

        {playing || backdrop === undefined ? null : (
          <Image source={{ uri: backdrop }} contentFit="cover" className="absolute inset-0" />
        )}

        <SubtitleOverlay
          url={subtitleUrl}
          style={preferences.subtitleStyle}
          preview={panel === "appearance"}
          positionSeconds={media.positionSeconds}
          delayMs={snapshot.subtitleDelayMs}
          raised={
            locked
              ? unlockHint
              : visible || loading || panel === "timing" || showUndo || offer !== undefined
          }
        />

        <Pressable
          className="absolute inset-0"
          accessibilityLabel={visible ? "Hide controls" : "Show controls"}
          onPress={() => {
            if (locked) {
              setUnlockHint(true);

              return;
            }

            if (visible) {
              hideControls();
              setHeld(false);
            } else {
              poke();
            }
          }}
        />

        {transport?.kind === "loading" && covered ? (
          <View className="absolute inset-0 items-center justify-center" pointerEvents="none">
            <TransportSpinner note={transport.note} />
          </View>
        ) : null}

        {transport !== null &&
        (visible || loading) &&
        !covered &&
        panel !== "appearance" &&
        panel !== "timing" ? (
          <Animated.View
            entering={FadeIn}
            exiting={FadeOut}
            className="absolute inset-0"
            pointerEvents="box-none"
          >
            <PlayerControls
              title={name}
              detail={detailLine}
              transport={transport}
              positionSeconds={media.positionSeconds}
              durationSeconds={durationSeconds}
              segments={segments}
              rateLabel={`${speedLabel(snapshot.rate)} Speed`}
              brightness={brightness}
              volume={volume}
              more={more}
              sleepTimer={
                inSession
                  ? null
                  : {
                      timeLeft:
                        sleepTimer.leftMs === null ? null : formatSleepTimeLeft(sleepTimer.leftMs),
                      itemKey: params.episodeId === undefined ? null : sleepKey,
                      onChoose: (choice) => {
                        controller?.recordViewerAction(PlayerDiagnostics.sleepTimerAction(choice));
                        sleepTimer.set(choice);
                      },
                      onCustom: () => setPanel("sleep"),
                      onCancel: sleepTimerRuns(sleepTimer.timer)
                        ? () => {
                            controller?.recordViewerAction(
                              PlayerDiagnostics.sleepTimerAction(null),
                            );
                            cancelSleepTimer();
                          }
                        : null,
                    }
              }
              tileAt={tileAt}
              onClose={close}
              onTogglePlay={togglePlay}
              onSeek={seekFromControls}
              onLock={() => {
                setLocked(true);
                hideControls();
                setUnlockHint(true);
              }}
              onSpeed={() => setPanel("speed")}
              onAudioSubtitles={() => {
                if (snapshot.playback !== null) setPanel("audio");
              }}
              nextLabel={itemId === undefined ? "Next Episode" : "Next in Playlist"}
              onNext={
                nextAction === null
                  ? null
                  : () => {
                      controller?.recordViewerAction(
                        ViewerAction.cases.Episode.make({ how: "next-button" }),
                      );
                      nextAction();
                    }
              }
              onBrightness={setBrightness}
              onVolume={setVolume}
              onInteract={poke}
              onDismiss={() => {
                hideControls();
                setHeld(false);
              }}
              locked={
                inSession && !together.mayControl
                  ? `Only ${together.hostName} can pause or seek`
                  : undefined
              }
            />
          </Animated.View>
        ) : null}
        {showUndo ? (
          <SegmentButton
            raised={visible || loading}
            label="Undo"
            onPress={() => {
              const fromSeconds = (controller?.port.positionMs() ?? 0) / 1000;
              const undone = jump.undo();

              if (undone !== null) {
                controller?.recordViewerAction(
                  PlayerDiagnostics.seekAction(undone.fromMs / 1000),
                  fromSeconds,
                );
              }
            }}
          />
        ) : locked || offer === undefined ? null : (
          <SegmentButton
            raised={visible}
            label={segmentLabel(offer)}
            onPress={() => {
              const jumped = jump.skip(offer);

              if (jumped !== null) {
                controller?.recordViewerAction(
                  PlayerDiagnostics.skipAction(offer.kind, jumped.targetMs / 1000),
                  jumped.fromMs / 1000,
                );
              }
            }}
          />
        )}
      </View>

      {showClose ? (
        <Animated.View
          entering={FadeIn}
          exiting={FadeOut}
          className="absolute right-6 bottom-6 flex-row gap-2 rounded-card bg-dark-surface-raised/94 p-2"
        >
          <Button label="Watch Credits" variant="glass" onPress={() => setCreditsDismissed(true)} />
          <Button label="Close" onPress={close} />
        </Animated.View>
      ) : null}

      {showNext ? (
        <NextEpisodeCard
          show={name}
          playing={detailLine}
          next={"itemId" in next ? next.video : next}
          stillUrl={"itemId" in next ? undefined : stillOf(next)}
          countdownMs={countdownMs}
          {...(counting
            ? {}
            : { headline: "itemId" in next ? "Up Next in Playlist" : "Next Episode" })}
          onWatchCredits={() => setCreditsDismissed(true)}
          onPlayNext={() => {
            controller?.recordViewerAction(ViewerAction.cases.Episode.make({ how: "play-next" }));
            advance();
          }}
        />
      ) : null}

      {shownCard === null || panel !== null ? null : (
        <NextEpisodeCard
          show={name}
          playing={detailLine}
          next={shownCard.episode}
          stillUrl={stillOf(shownCard.episode)}
          countdownMs={shownCard.countdownMs}
          creditsLabel={shownCard.canWatchCredits ? "Watch Credits" : "Close"}
          onWatchCredits={
            shownCard.canWatchCredits
              ? follow.watchCredits
              : () => setClosedCard(shownCard.episode.id)
          }
          onPlayNext={
            shownCard.canPlayNow
              ? () => {
                  controller?.recordViewerAction(
                    ViewerAction.cases.Episode.make({ how: "play-next" }),
                  );
                  together.actions.playQueued();
                }
              : null
          }
        />
      )}

      <SessionNotice
        stopped={together.stopped}
        hostAway={inSession && !together.hosting && together.hostAway}
        hostName={together.hostName}
        onKeepWatching={together.actions.goSolo}
        onLeave={() => {
          together.actions.leave();
          close();
        }}
        onClose={close}
      />

      {asking ? (
        <StillWatchingPanel
          onContinue={() => {
            stillWatching.continueWatching();
            controller?.recordViewerAction(ViewerAction.cases.Episode.make({ how: "play-next" }));
            playNext?.();
          }}
          onDone={stillWatching.done}
        />
      ) : null}

      {panel === "session" && together.session !== null ? (
        <SessionPanel
          session={together.session}
          self={person.userId}
          queue={follow.queue}
          actions={together.actions}
          onClose={() => setPanel(null)}
        />
      ) : null}

      {locked && unlockHint ? (
        <Animated.View
          entering={FadeIn}
          exiting={FadeOut}
          className="absolute right-0 bottom-6 left-0 items-center"
        >
          <Pressable
            onPress={() => {
              setLocked(false);
              setUnlockHint(false);
              poke();
            }}
            accessibilityRole="button"
            accessibilityLabel="Unlock Controls"
            className="h-13 w-46 flex-row items-center justify-center gap-2 rounded-pill bg-dark-surface-raised active:opacity-80"
          >
            <Icon icon={LockKeyhole} tone="onMedia" size="inline" />
            <Text variant="bodyStrong" tone="onMedia">
              Unlock Controls
            </Text>
          </Pressable>
        </Animated.View>
      ) : null}

      {panel === "audio" && started !== null && snapshot.playback !== null ? (
        <AudioSubtitlesPanel
          audio={started.file.probe.audio}
          audioStreamIndex={snapshot.audioStreamIndex}
          search={
            canFindSubtitles ? (
              <SubtitleSearch
                fileId={subtitleSearchFileId}
                compact
                compactFill={subtitle === undefined || !Playback.needsSubtitleBurnIn(subtitle)}
                label={snapshot.subtitleId === null ? "Find subtitles" : "Find"}
                onChange={(change) => {
                  controller?.updateSubtitle(change);

                  if ("track" in change) setPanel(null);
                }}
              />
            ) : null
          }
          subtitles={snapshot.playback.stream.subtitles}
          subtitleId={snapshot.subtitleId}
          subtitleDelivery={snapshot.subtitleDelivery}
          burnedInSubtitle={snapshot.playback.stream.burnedInSubtitle ?? null}
          canBurnIn={download === null}
          subtitleBurnError={snapshot.subtitleBurnError}
          onBurnIn={(burn) => {
            controller?.setSubtitleBurnIn(burn);
          }}
          subtitleDelayMs={snapshot.subtitleDelayMs}
          onAudio={(index) => controller?.selectAudio(index)}
          onAppearance={subtitleUrl === null ? null : () => setPanel("appearance")}
          onTiming={subtitleUrl === null ? null : () => setPanel("timing")}
          onSubtitle={(id) => controller?.selectSubtitle(id)}
          onClose={() => setPanel(null)}
        />
      ) : null}

      {panel === "appearance" && subtitleUrl !== null ? (
        <SubtitleAppearancePanel onClose={() => setPanel(null)} />
      ) : null}

      {panel === "timing" && subtitleUrl !== null ? (
        <SubtitleTimingOverlay
          delayMs={snapshot.subtitleDelayMs}
          onDelay={(ms) => controller?.setSubtitleDelay(ms)}
          onDone={() => setPanel("audio")}
        />
      ) : null}

      {panel === "quality" ? (
        <QualityPanel
          quality={snapshot.quality}
          stream={snapshot.playback?.stream ?? null}
          onQuality={(quality) => {
            controller?.selectQuality(quality);
            setPanel(null);
          }}
          onClose={() => setPanel(null)}
        />
      ) : null}

      {panel === "speed" ? (
        <SpeedPanel
          rate={snapshot.rate}
          onRate={(rate) => {
            controller?.setRate(rate);
            setPanel(null);
          }}
          onClose={() => setPanel(null)}
        />
      ) : null}

      {panel === "episodes" && episode !== null ? (
        <EpisodesPanel
          title={`${name} · Season ${String(episode.seasonNumber)}`}
          episodes={localSeason?.episodes ?? seasonEpisodes}
          playingId={episode.id}
          stillUrl={stillOf}
          onEpisode={(item) => {
            setPanel(null);

            if (item.id !== asEpisodeId(episode.id)) {
              controller?.recordViewerAction(ViewerAction.cases.Episode.make({ how: "list" }));
            }

            playEpisode(item.id);
          }}
          onClose={() => setPanel(null)}
        />
      ) : null}

      {panel === "sleep" ? (
        <SleepTimerPanel
          onStart={(minutes) => {
            const choice = { kind: "after", minutes } as const;

            controller?.recordViewerAction(PlayerDiagnostics.sleepTimerAction(choice));
            sleepTimer.set(choice);
            setPanel(null);
          }}
          onClose={() => setPanel(null)}
        />
      ) : null}

      {panel === "chapters" ? (
        <ChaptersPanel
          chapters={chapters}
          onChapter={(chapter) => {
            seekTo(chapter.startSeconds);
            setPanel(null);
          }}
          onClose={() => setPanel(null)}
        />
      ) : null}

      {stopped === null && !failedStart ? null : (
        <StoppedPanel
          stop={stopped}
          onRetry={() => {
            if (startStep === null) {
              controller?.retry();
            } else {
              restart.current({ kind: "again", failed: false, intentAt: Date.now() });
            }
          }}
          onLowerQuality={snapshot.playback === null ? null : () => controller?.tryLowerQuality()}
          onClose={close}
        />
      )}
    </View>
  );
}

/**
 * Over the player while its group session waits for its host, or after it ended or took the viewer
 * out: go on alone, or leave.
 */
function SessionNotice({
  stopped,
  hostAway,
  hostName,
  onKeepWatching,
  onLeave,
  onClose,
}: {
  readonly stopped: SessionStop | null;
  readonly hostAway: boolean;
  readonly hostName: string;
  readonly onKeepWatching: () => void;
  readonly onLeave: () => void;
  readonly onClose: () => void;
}) {
  if (stopped === null && !hostAway) return null;

  const title =
    stopped === null
      ? `${hostName} Left the Session`
      : stopped.kind === "ended"
        ? `${hostName} Ended the Session`
        : "You’re No Longer in This Session";

  return (
    <ProblemPanel
      title={title}
      description={stopped === null ? "Paused for everyone until they come back." : ""}
      primary={{ label: "Keep Watching on My Own", retry: false, onPress: onKeepWatching }}
      secondary={
        stopped === null
          ? { label: "Leave Session", onPress: onLeave }
          : { label: "Close", onPress: onClose }
      }
      onClose={stopped === null ? onLeave : onClose}
    />
  );
}

function StoppedPanel({
  stop,
  onRetry,
  onLowerQuality,
  onClose,
}: {
  readonly stop: PlaybackStop | null;
  readonly onRetry: () => void;
  readonly onLowerQuality: (() => void) | null;
  readonly onClose: () => void;
}) {
  const interrupted = (description: string) => (
    <ProblemPanel
      title="Playback interrupted"
      description={description}
      primary={{ label: "Retry", retry: true, onPress: onRetry }}
      secondary={
        onLowerQuality === null ? null : { label: "Try Lower Quality", onPress: onLowerQuality }
      }
      onClose={onClose}
    />
  );

  if (stop === null) return interrupted("Playback stopped. Try again in a moment.");

  return PlaybackStop.$match(stop, {
    Missing: () => (
      <ProblemPanel
        title="File unavailable"
        description="The library folder can't be reached."
        primary={{ label: "Try Again", retry: false, onPress: onRetry }}
        secondary={{ label: "Choose Another Version", onPress: onClose }}
        onClose={onClose}
      />
    ),
    Unsupported: () => (
      <ProblemPanel
        title="Can't play on iPhone"
        description="This file can't be played or converted for this device."
        primary={{ label: "Choose Another Version", retry: false, onPress: onClose }}
        secondary={null}
        onClose={onClose}
      />
    ),
    Interrupted: ({ message }) => interrupted(message),
  });
}

const connectionOf = (state: Network.NetworkState): Connection => {
  if (state.type === Network.NetworkStateType.CELLULAR) return "cellular";

  return state.type === undefined ||
    state.type === Network.NetworkStateType.UNKNOWN ||
    state.type === Network.NetworkStateType.NONE
    ? "unknown"
    : "other";
};

interface MobileDataGate {
  readonly step: MobileDataStep;
  readonly saveData: boolean;
  readonly allow: (saveData: boolean) => void;
}

const useMobileDataGate = (streamed: boolean): MobileDataGate => {
  const { mobileData } = usePreferences();
  const [preference] = useState(mobileData);

  const [gate, setGate] = useState<{
    readonly connection: Connection | null;
    readonly step: MobileDataStep;
    readonly saveData: boolean;
  }>({ connection: null, step: "checking", saveData: false });

  useEffect(() => {
    if (!streamed) return undefined;

    let live = true;
    let heard = false;

    const apply = (connection: Connection): void => {
      if (!live) return;

      setGate((current) => {
        if (connection === current.connection) return current;

        if (connection === "unknown" && current.connection !== null) return current;

        return {
          connection,
          step: mobileDataStep(preference, connection, current.step),
          saveData: false,
        };
      });
    };

    const subscription = Network.addNetworkStateListener((state) => {
      const connection = connectionOf(state);

      if (connection === "unknown") return;
      heard = true;
      apply(connection);
    });

    void Network.getNetworkStateAsync().then(
      (state) => {
        if (!heard) apply(connectionOf(state));

        return undefined;
      },
      () => {
        if (!heard) apply("unknown");
      },
    );

    return () => {
      live = false;
      subscription.remove();
    };
  }, [preference, streamed]);

  return {
    step: gate.step,
    saveData: gate.saveData,
    allow: (saveData) =>
      setGate((current) => {
        if (current.step === "resume") return { ...current, step: "play" };

        if (current.step !== "ask") return current;

        return { ...current, step: "play", saveData };
      }),
  };
};

const closePlayer = (): void => router.back();

function MobileDataPanel({
  step,
  following,
  onPlay,
}: {
  readonly step: Exclude<MobileDataStep, "play">;
  readonly following: boolean;
  readonly onPlay: (saveData: boolean) => void;
}) {
  if (step === "checking") {
    return (
      <View className="flex-1 items-center justify-center bg-dark-bg">
        <Spinner />
      </View>
    );
  }

  if (step === "ask") {
    return (
      <View className="flex-1 bg-dark-bg">
        <ProblemPanel
          title={following ? "Can’t follow the session" : "Play on mobile data?"}
          description="This iPhone is on mobile data. Choose a playback option to continue."
          primary={{ label: "Play", retry: false, onPress: () => onPlay(false) }}
          secondary={{
            label: `Play at ${DATA_SAVER_QUALITY} to Save Data`,
            onPress: () => onPlay(true),
          }}
          onClose={closePlayer}
        />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-dark-bg">
      <ProblemPanel
        title={
          following
            ? "Can’t follow the session"
            : step === "resume"
              ? "Wi-Fi connected"
              : "Waiting for Wi-Fi"
        }
        description={
          step === "resume"
            ? "You can resume playback on Wi-Fi."
            : "App Settings streams on Wi-Fi only."
        }
        primary={
          step === "resume"
            ? { label: "Resume", retry: false, onPress: () => onPlay(false) }
            : { label: "Close", retry: false, onPress: closePlayer }
        }
        secondary={null}
        onClose={closePlayer}
      />
    </View>
  );
}

/**
 * The player for `params`, starting again when the last start ended or failed to start.
 *
 * @param sleepTimer - The watch screen's sleep timer, which outlives each episode's player.
 * @param stillWatching - The watch screen's still-watching count, which outlives each player.
 */
export function PlayerScreen({
  params,
  locked,
  setLocked,
  continued,
  onContinue,
  sleepTimer,
  stillWatching,
}: WatchControls & {
  readonly params: WatchParams;
  readonly sleepTimer: SleepTimerControl;
  readonly stillWatching: StillWatchingControl;
}) {
  const preferences = usePreferences();
  const [skips] = useState(() => new SegmentSkips());
  const data = useMobileDataGate(params.download === undefined);

  const [choices, setChoices] = useState<StartChoices>({
    quality: preferences.quality,
    tracks: null,
  });

  // A stall hold outlives the attempt that took it: a new playback session remounts the attempt,
  // and its follower plays the session on (ADR 0017).
  const carriedRef = useRef<CarriedHold>(NO_HOLD);

  const [attempt, setAttempt] = useState<Attempt>(() => ({
    key: 0,
    startAtMs: params.at ?? (params.start === "beginning" ? 0 : null),
    failures: 0,
    intentAt: Date.now(),
    play: true,
  }));

  const restart = useCallback((next: Restart) => {
    if (next.kind === "at") setChoices(next.choices);

    setAttempt((current) =>
      next.kind === "again"
        ? {
            ...current,
            key: current.key + 1,
            failures: next.failed ? current.failures + 1 : 0,
            intentAt: next.intentAt ?? current.intentAt,
          }
        : {
            key: current.key + 1,
            startAtMs: next.positionMs,
            failures: 0,
            intentAt: next.intentAt,
            play: next.play,
          },
    );
  }, []);

  // The player's own safe area: the modal turns to landscape, where the app's provider would still
  // report the portrait insets.
  return (
    <SafeAreaProvider>
      <PlayerSession
        key={attempt.key}
        skips={skips}
        locked={locked}
        setLocked={setLocked}
        continued={continued}
        onContinue={onContinue}
        params={params}
        attempt={attempt}
        onRestart={restart}
        choices={choices}
        data={data}
        carriedRef={carriedRef}
        sleepTimer={sleepTimer}
        stillWatching={stillWatching}
      />
    </SafeAreaProvider>
  );
}
