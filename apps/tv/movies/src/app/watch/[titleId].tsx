import { ViewerAction } from "@lar-media/contracts/diagnostics";
import { segmentLabel, visibleSegment } from "@lar-media/contracts/segments";
import type { MediaSegment } from "@lar-media/contracts/segments";
import {
  SleepTimer,
  sleepHoldsAutoplay,
  sleepPausesPlayback,
} from "@lar-media/contracts/sleep-timer";
import { useServer } from "@lar-media/mobile-core/connection";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { asEpisodeId, asMediaFileId, asTitleId } from "@lar-media/movies-core/catalog";
import { mediaServerOf } from "@lar-media/movies-core/media-server";
import { capabilitiesOn, isAppleTv4K } from "@lar-media/movies-core/player/capabilities";
import { screenShowsHdr } from "@lar-media/movies-core/player/hdr-screen";
import { startArgs, startPlay } from "@lar-media/movies-core/player/play-session";
import {
  PlayerController,
  PlayerPhase,
  PlaySource,
} from "@lar-media/movies-core/player/playback-controller";
import { PlaybackStop } from "@lar-media/movies-core/player/policy";
import { drawnSubtitleUrl } from "@lar-media/movies-core/player/subtitle-cues";
import { useSleepTimer } from "@lar-media/movies-core/player/use-sleep-timer";
import type { SleepTimerControl } from "@lar-media/movies-core/player/use-sleep-timer";
import { DEFAULT_PREFERENCES, syncedOf } from "@lar-media/movies-core/preferences";
import type { PlaybackPreferences } from "@lar-media/movies-core/preferences";
import { useStillWatching } from "@lar-media/movies-core/player/use-still-watching";
import type { StillWatchingControl } from "@lar-media/movies-core/player/use-still-watching";
import { PlayerDiagnostics } from "@lar-media/sdk/effect";
import { usePlatform } from "@lar-media/sdk/react";
import { FocusButton } from "@lar-media/tv-ui/controls";
import { TV_MARGIN_X, TV_MARGIN_Y, TvLoading, TvMessage, TvScreen } from "@lar-media/tv-ui/layout";
import { useTvRemote } from "@lar-media/tv-ui/remote";
import { Result } from "effect";
import * as Device from "expo-device";
import { router, useLocalSearchParams } from "expo-router";
import { createVideoPlayer, VideoView } from "expo-video";
import type { TransportMenu } from "expo-video";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { RefObject } from "react";
import { AppState, StyleSheet, useTVEventHandler, View } from "react-native";

import { NextEpisode, OFFER_HEIGHT, PlaybackButton } from "@/components/next-episode";
import { SubtitleOverlay } from "@/components/subtitle-overlay";
import { useNextEpisode } from "@/components/use-next-episode";
import { inTime } from "@/lib/in-time";
import { isRemoteInput, playingEpisodeId } from "@/lib/next-episode";
import { forNextEpisode, playedAfter, startingAudio, startingSubtitle } from "@/lib/play-tracks";
import type { PlayedTracks } from "@/lib/play-tracks";
import { decideSessionRestart, RECOVERED_AFTER_MS } from "@/lib/playback-recovery";
import { playerControls } from "@/lib/player-controls";
import { playerMetadata } from "@/lib/player-metadata";
import type { TvController } from "@/lib/tv-controller";
import { viewerSeekMs } from "@/lib/viewer-seek";

/** Empty bar controls passed until the first frame, and while AVKit's own controls are hidden. */
const NO_MENUS: ReadonlyArray<TransportMenu> = [];

/** How long a film waits for details it can play without. */
const DETAILS_WAIT_MS = 2_000;

/** The height that clears the title and timeline of the system player's bar. */
const ABOVE_BAR = 300;

const paramOrNull = (value: string | undefined): string | null =>
  value !== undefined && value !== "" ? value : null;

const stopDescription = (stop: PlaybackStop): string =>
  PlaybackStop.$match(stop, {
    Interrupted: ({ message }) => message,
    Missing: () => "The media file is unavailable on the server.",
    Unsupported: () => "This media format is not supported on this Apple TV.",
  });

interface LaunchRequest {
  readonly resumeOverrideMs: number | null;
  readonly playImmediately: boolean;
  readonly intentAt: number | null;
  readonly nonce: number;
}

type WatchParams = {
  readonly titleId?: string;
  readonly episodeId?: string;
  readonly mediaFileId?: string;
  readonly fromStart?: string;
};

/** Activity, sleep timer, and chosen quality span episodes. Each player owns one file and its retries. */
export default function WatchRoute() {
  const params = useLocalSearchParams<WatchParams>();
  const sleepTimer = useSleepTimer();
  const stillWatching = useStillWatching(router.back);
  const carried = useRef<PlayedTracks | null>(null);

  useTVEventHandler(({ eventType }) => {
    if (isRemoteInput(eventType)) stillWatching.acted();
  });

  return (
    <Player
      key={[params.titleId, params.episodeId, params.mediaFileId, params.fromStart].join("|")}
      params={params}
      sleepTimer={sleepTimer}
      stillWatching={stillWatching}
      carried={carried}
    />
  );
}

function Player({
  params,
  sleepTimer,
  stillWatching,
  carried,
}: {
  readonly params: WatchParams;
  readonly sleepTimer: SleepTimerControl;
  readonly stillWatching: StillWatchingControl;
  readonly carried: RefObject<PlayedTracks | null>;
}) {
  const server = useServer();
  const platform = usePlatform();

  const rawTitleId = paramOrNull(params.titleId);
  const titleId = rawTitleId === null ? null : asTitleId(rawTitleId);
  const rawEpisodeId = paramOrNull(params.episodeId);
  const episodeId = rawEpisodeId === null ? null : asEpisodeId(rawEpisodeId);
  const rawMediaFileId = paramOrNull(params.mediaFileId);
  const mediaFileId = rawMediaFileId === null ? null : asMediaFileId(rawMediaFileId);
  const fromStart = params.fromStart === "1";

  const [startError, setStartError] = useState<string | null>(null);
  const [segments, setSegments] = useState<ReadonlyArray<MediaSegment>>([]);
  const [controller, setController] = useState<TvController | null>(null);
  const controllerRef = useRef<TvController | null>(null);
  const restartsRef = useRef(0);
  /** True while the controller follows the app going to the background or coming back. */
  const switchingAppRef = useRef(false);
  /** Where playback last stood, for a retry; null before anything played. */
  const reachedMs = useRef<number | null>(null);
  /** Where this session's playback was first seen; null until then. */
  const playedFromMs = useRef<number | null>(null);

  const [preferences, setPreferences] = useState<PlaybackPreferences>(DEFAULT_PREFERENCES);
  /** The episode a show's Play button opened, which every later session goes on with. */
  const openedEpisode = useRef(episodeId);
  /** What this film last played with; null until its first subtitles are chosen. */
  const playedTracks = useRef<PlayedTracks | null>(null);
  /** The session whose subtitles were chosen. */
  const subtitlesFor = useRef<string | null>(null);
  const [barVisible, setBarVisible] = useState(false);

  /** A film that comes back paused waits for Play; AVKit would show it loading until then. */
  const [held, setHeld] = useState(false);

  const [launch, setLaunch] = useState<LaunchRequest>(() => ({
    resumeOverrideMs: null,
    playImmediately: true,
    intentAt: Date.now(),
    nonce: 0,
  }));

  useEffect(() => {
    if (titleId === null) return undefined;

    let cancelled = false;

    playedFromMs.current = null;
    playedTracks.current ??= carried.current;

    const initialQuality = playedTracks.current?.quality ?? "auto";
    const initialRate = playedTracks.current?.rate ?? 1;

    const hdr = screenShowsHdr();
    const tv4k = isAppleTv4K(Device.modelId);
    const capabilities = capabilitiesOn(hdr, "tvos", tv4k);
    const mediaServer = mediaServerOf(platform, server.mediaUrl);

    const nextController = new PlayerController({
      services: {
        report: platform.movies.play.report,
        sendDiagnostics: mediaServer.reportClientEvents,
      },
      createVideo: (source) => createVideoPlayer(source),
      onNewSession: (positionMs, nextIntentAt, shouldPlay) => {
        if (cancelled) return;

        reachedMs.current = positionMs;

        // Coming back to the app starts a session of its own accord, not because one failed.
        if (!switchingAppRef.current) {
          const decision = decideSessionRestart(restartsRef.current);

          if (decision.kind === "exhausted") {
            // Nothing replaces this session, so its stream and player end here.
            nextController.dispose();
            setStartError("Playback stopped after repeated session restarts.");

            return;
          }

          restartsRef.current = decision.nextCount;
        }

        setHeld(!shouldPlay);
        setLaunch((current) => ({
          resumeOverrideMs: positionMs,
          playImmediately: shouldPlay,
          intentAt: nextIntentAt,
          nonce: current.nonce + 1,
        }));
      },
      quality: initialQuality,
      rate: initialRate,
      intentAt: launch.intentAt,
      play: launch.playImmediately,
      session: () => false,
      background: AppState.currentState === "background",
      hdrScreen: hdr,
      platform: "tvos",
      tv4k,
      deviceModel: Device.modelId,
    });

    controllerRef.current?.dispose();
    controllerRef.current = nextController;
    setController(nextController);
    setStartError(null);
    setSegments([]);
    setBarVisible(false);

    const begin = async () => {
      const args = startArgs(
        { titleId, episodeId: openedEpisode.current },
        mediaFileId,
        capabilities,
      );

      // A film plays without its name or the saved languages when either fails or takes long to load.
      const [started, title, settings] = await Promise.all([
        startPlay(platform.movies.play, args, server.mediaUrl),
        inTime(platform.movies.titles.get({ titleId }), DETAILS_WAIT_MS),
        inTime(platform.core.settings.get(), DETAILS_WAIT_MS),
      ]);

      if (cancelled) return;

      if (Result.isFailure(started)) {
        setStartError(describeFailure(started.failure));

        return;
      }

      const play = started.success;

      openedEpisode.current =
        play.started.episodeId === null ? null : asEpisodeId(play.started.episodeId);

      setSegments(play.start.file.segments?.filter(visibleSegment) ?? []);

      if (title !== null) {
        nextController.setMetadata(
          playerMetadata({
            titleName: title.name,
            episode: play.started.episode,
            extraTitle: play.started.file.extraTitle,
          }),
        );
      }

      const saved =
        settings === null ? DEFAULT_PREFERENCES : { ...DEFAULT_PREFERENCES, ...syncedOf(settings) };

      if (settings !== null) setPreferences(saved);

      const startAtMs = launch.resumeOverrideMs ?? (fromStart ? 0 : play.start.resumePositionMs);

      nextController.start(
        PlaySource.Streamed({
          play,
          atMs: startAtMs,
          audioStreamIndex: startingAudio(
            saved,
            play.started.file.probe.audio,
            playedTracks.current,
          ),
        }),
      );
    };

    void begin();

    return () => {
      cancelled = true;

      const ended = nextController.getSnapshot();

      playedTracks.current = playedAfter(
        playedTracks.current,
        ended,
        ended.playback !== null && ended.playback.started.sessionId === subtitlesFor.current,
      );
      carried.current = forNextEpisode(playedTracks.current);
      nextController.dispose();

      if (controllerRef.current === nextController) controllerRef.current = null;
    };
  }, [titleId, episodeId, mediaFileId, fromStart, platform, server.mediaUrl, launch, carried]);

  useEffect(() => {
    if (controller === null) return undefined;

    const subscription = AppState.addEventListener("change", (status) => {
      switchingAppRef.current = true;
      controller.appStateChanged(status);
      switchingAppRef.current = false;
    });

    return () => subscription.remove();
  }, [controller]);

  const snapshot = useSyncExternalStore(
    (listener) => (controller === null ? () => undefined : controller.subscribe(listener)),
    () => (controller === null ? null : controller.getSnapshot()),
  );

  const portState = useSyncExternalStore(
    (listener) =>
      controller === null ? () => undefined : controller.port.subscribeState(listener),
    () => (controller === null ? null : controller.port.getState()),
  );

  const playback = snapshot?.playback ?? null;

  useEffect(() => {
    if (controller === null || playback === null) return;

    if (subtitlesFor.current === playback.started.sessionId) return;
    subtitlesFor.current = playback.started.sessionId;
    controller.selectSubtitle(
      startingSubtitle(preferences, playback.stream.subtitles, playedTracks.current),
      { record: false },
    );
  }, [controller, playback, preferences]);

  const audioStreamIndex = snapshot?.audioStreamIndex ?? null;
  const subtitleId = snapshot?.subtitleId ?? null;
  const quality = snapshot?.quality ?? "auto";
  const rate = snapshot?.rate ?? 1;
  const started = playback?.started;
  const playingEpisode = playingEpisodeId(started?.episodeId, started?.file.extraTitle);
  const sleepKey = `${rawTitleId ?? ""}:${playingEpisode ?? ""}`;
  const episodeSleepKey = playingEpisode === null ? null : sleepKey;
  const durationSeconds = (started?.file.probe.durationMs ?? 0) / 1000;
  const positionSeconds = portState?.positionSeconds ?? 0;
  const positionMs = positionSeconds * 1000;
  const watching = snapshot !== null && PlayerPhase.$is("Playing")(snapshot.phase);

  const stopped =
    startError !== null || (snapshot !== null && PlayerPhase.$is("Stopped")(snapshot.phase));

  const sleepLeftMs =
    durationSeconds > 0 ? (Math.max(0, durationSeconds - positionSeconds) * 1000) / rate : null;

  const playingForSleep = watching && portState?.playing === true;

  const {
    report: reportToSleepTimer,
    set: setSleepTimerChoice,
    cancel: cancelSleepTimer,
    timer: activeSleepTimer,
    choice: activeSleepChoice,
    volume: sleepFade,
  } = sleepTimer;

  useEffect(() => {
    if (watching) {
      reportToSleepTimer({ itemKey: sleepKey, leftMs: sleepLeftMs, playing: playingForSleep });
    }
  }, [reportToSleepTimer, watching, sleepKey, sleepLeftMs, playingForSleep]);

  const sleepPauses = sleepPausesPlayback(activeSleepTimer);

  // Pauses as the sleep timer runs out, and pauses the next episode too if the timer ran out while
  // it loaded; the sound stays off until the pause. A player that already stands still, paused,
  // ended, stalled, stopped, or held, never reports the pause, so it is reported here. Then the
  // next Play is the viewer's.
  useEffect(() => {
    if (!sleepPauses) return;

    if (watching) {
      if (playingForSleep) {
        controller?.recordViewerAction(ViewerAction.cases.Pause.make({ by: "sleep-timer" }));
      }

      controller?.port.pause();
    }

    if (stopped || held || (watching && !playingForSleep)) {
      reportToSleepTimer({ itemKey: sleepKey, leftMs: null, playing: false });
    }
  }, [
    sleepPauses,
    watching,
    stopped,
    held,
    playingForSleep,
    controller,
    reportToSleepTimer,
    sleepKey,
  ]);

  useEffect(() => {
    controller?.setVolume(sleepPauses ? 0 : sleepFade);
  }, [controller, sleepPauses, sleepFade]);

  useEffect(() => {
    if (positionMs <= 0) return;

    reachedMs.current = positionMs;
    playedFromMs.current ??= positionMs;

    if (positionMs - playedFromMs.current >= RECOVERED_AFTER_MS) restartsRef.current = 0;
  }, [positionMs]);

  const playHeld = () => {
    setHeld(false);
    controllerRef.current?.recordViewerAction(ViewerAction.cases.Play.make({}));
    void controllerRef.current?.port.play();
  };

  const sleepsAtEnd = activeSleepChoice?.kind === "itemEnd";

  /** A timer to this episode's end has no say over the one the viewer picks instead. */
  const leaveEpisode = useCallback(() => {
    if (sleepsAtEnd) cancelSleepTimer();
  }, [sleepsAtEnd, cancelSleepTimer]);

  const next = useNextEpisode({
    snapshot: startError === null ? snapshot : null,
    media: portState,
    segments,
    controller,
    stillWatching,
    held,
    sleepHoldsAutoplay: sleepHoldsAutoplay(activeSleepTimer, sleepKey),
    slept: SleepTimer.$is("Slept")(activeSleepTimer),
    onJump: leaveEpisode,
  });

  const barControls = useMemo(
    () =>
      playback === null || controller === null
        ? []
        : playerControls({
            audio: playback.started.file.probe.audio,
            audioStreamIndex,
            subtitles: playback.stream.subtitles,
            subtitleId,
            quality,
            stream: playback.stream,
            rate,
            sleepTimer: activeSleepTimer,
            sleepChoice: activeSleepChoice,
            episodeSleepKey,
            onSubtitle: (id) => controller.selectSubtitle(id),
            onAudio: (streamIndex) => controller.selectAudio(streamIndex),
            onQuality: (nextQuality) => controller.selectQuality(nextQuality),
            onRate: (nextRate) => controller.setRate(nextRate),
            onSleep: (choice) => {
              controller.recordViewerAction(PlayerDiagnostics.sleepTimerAction(choice));
              setSleepTimerChoice(choice);
            },
            onCancelSleep: () => {
              if (activeSleepChoice !== null) {
                controller.recordViewerAction(PlayerDiagnostics.sleepTimerAction(null));
              }

              cancelSleepTimer();
            },
            onNextEpisode: next.jump,
          }),
    [
      playback,
      controller,
      audioStreamIndex,
      subtitleId,
      quality,
      rate,
      activeSleepTimer,
      activeSleepChoice,
      episodeSleepKey,
      setSleepTimerChoice,
      cancelSleepTimer,
      next.jump,
    ],
  );

  const menus = useMemo(() => barControls.map((control) => control.menu), [barControls]);

  const asking = next.action?.kind === "ask";
  /** Menus given to AVKit while its controls are off keep focus from the app's own buttons. */
  const controls = !held && !asking;
  const bottom = barVisible && controls ? ABOVE_BAR : TV_MARGIN_Y;

  useTvRemote({ enabled: held && !asking, onPlayPause: playHeld });

  const retry = () => {
    restartsRef.current = 0;
    setHeld(false);
    setStartError(null);
    setLaunch((current) => ({
      resumeOverrideMs: reachedMs.current ?? current.resumeOverrideMs,
      playImmediately: true,
      intentAt: Date.now(),
      nonce: current.nonce + 1,
    }));
  };

  if (titleId === null) {
    return (
      <TvScreen>
        <TvMessage
          title="Title not found"
          actions={[{ label: "Go back", onPress: () => router.back() }]}
        />
      </TvScreen>
    );
  }

  if (startError !== null) {
    return (
      <TvScreen>
        <TvMessage
          title="This didn’t start"
          description={startError}
          actions={[{ label: "Try again", onPress: retry }]}
        />
      </TvScreen>
    );
  }

  if (snapshot !== null && PlayerPhase.$is("Stopped")(snapshot.phase)) {
    return (
      <TvScreen>
        <TvMessage
          title="Playback stopped"
          description={stopDescription(snapshot.phase.stop)}
          actions={[
            {
              label: "Try again",
              onPress: () => {
                controller?.recordViewerAction(ViewerAction.cases.Retry.make({}));
                retry();
              },
            },
          ]}
        />
      </TvScreen>
    );
  }

  const video = snapshot?.video ?? null;

  const activeSegment =
    segments.find(
      (segment) =>
        segment.kind !== "credits" && positionMs >= segment.startMs && positionMs < segment.endMs,
    ) ?? null;

  return (
    <View style={styles.root}>
      {video !== null ? (
        <VideoView
          player={video}
          style={styles.video}
          nativeControls={controls}
          contentFit="contain"
          onFirstFrameRender={() => {
            controller?.showedFrame();
          }}
          onUserSeek={({ nativeEvent }) => {
            if (controller === null) return;

            stillWatching.acted();
            const { port } = controller;

            controller.seek(viewerSeekMs(nativeEvent, port.settling() ? port.positionMs() : null));
          }}
          transportMenus={controls && watching ? menus : NO_MENUS}
          onTransportMenuSelect={({ nativeEvent }) => {
            stillWatching.acted();
            barControls
              .find((control) => control.menu.id === nativeEvent.menuId)
              ?.pick(nativeEvent.itemId);
          }}
          onTransportBarVisibilityChange={({ nativeEvent }) => setBarVisible(nativeEvent.visible)}
        />
      ) : (
        <TvScreen>
          <TvLoading label="Starting" />
        </TvScreen>
      )}

      {snapshot === null || asking ? null : (
        <SubtitleOverlay
          url={drawnSubtitleUrl(snapshot)}
          style={preferences.subtitleStyle}
          positionSeconds={portState?.positionSeconds ?? 0}
          delayMs={snapshot.subtitleDelayMs}
          bottom={next.action === null ? bottom : bottom + OFFER_HEIGHT}
        />
      )}

      {held && !asking && video !== null ? (
        <View style={styles.playOverlay}>
          <FocusButton label="Play" icon="play" rank="primary" preferredFocus onPress={playHeld} />
        </View>
      ) : null}

      {next.action !== null && controller !== null ? (
        <NextEpisode action={next.action} controller={controller} bottom={bottom} />
      ) : !held &&
        activeSegment !== null &&
        activeSegment.kind !== "credits" &&
        controller !== null ? (
        <View style={styles.skipOverlay}>
          <PlaybackButton
            label={segmentLabel(activeSegment)}
            controller={controller}
            preferredFocus
            onPress={() => {
              controller.recordViewerAction(
                PlayerDiagnostics.skipAction(activeSegment.kind, activeSegment.endMs / 1000),
              );
              controller.seek(activeSegment.endMs, { record: false });
            }}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: "#000000",
  },
  video: {
    flex: 1,
  },
  playOverlay: {
    position: "absolute",
    left: TV_MARGIN_X,
    bottom: 96,
  },
  // Above AVKit's timeline, which shows while the film is paused.
  skipOverlay: {
    position: "absolute",
    right: TV_MARGIN_X,
    bottom: ABOVE_BAR,
  },
});
