import { segmentLabel, visibleSegment } from "@lar-media/contracts/segments";
import type { MediaSegment } from "@lar-media/contracts/segments";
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
import { usePlatform } from "@lar-media/sdk/react";
import { FocusButton } from "@lar-media/tv-ui/controls";
import { TV_MARGIN_X, TvLoading, TvMessage, TvScreen } from "@lar-media/tv-ui/layout";
import { Result } from "effect";
import * as Device from "expo-device";
import { useKeepAwake } from "expo-keep-awake";
import { router, useLocalSearchParams } from "expo-router";
import { createVideoPlayer, VideoView } from "expo-video";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { AppState, StyleSheet, View } from "react-native";

import { decideSessionRestart } from "@/lib/playback-recovery";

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

/** Full-screen Apple TV video player driven by `@lar-media/movies-core`'s `PlayerController`. */
export default function WatchRoute() {
  useKeepAwake();

  const server = useServer();
  const platform = usePlatform();

  const params = useLocalSearchParams<{
    readonly titleId?: string;
    readonly episodeId?: string;
    readonly mediaFileId?: string;
    readonly fromStart?: string;
  }>();

  const rawTitleId = paramOrNull(params.titleId);
  const titleId = rawTitleId === null ? null : asTitleId(rawTitleId);
  const rawEpisodeId = paramOrNull(params.episodeId);
  const episodeId = rawEpisodeId === null ? null : asEpisodeId(rawEpisodeId);
  const rawMediaFileId = paramOrNull(params.mediaFileId);
  const mediaFileId = rawMediaFileId === null ? null : asMediaFileId(rawMediaFileId);
  const fromStart = params.fromStart === "1";

  const [startError, setStartError] = useState<string | null>(null);
  const [segments, setSegments] = useState<ReadonlyArray<MediaSegment>>([]);
  const [controller, setController] = useState<PlayerController | null>(null);
  const controllerRef = useRef<PlayerController | null>(null);
  const restartsRef = useRef(0);

  const [launch, setLaunch] = useState<LaunchRequest>(() => ({
    resumeOverrideMs: null,
    playImmediately: true,
    intentAt: Date.now(),
    nonce: 0,
  }));

  useEffect(() => {
    restartsRef.current = 0;
  }, [titleId, episodeId, mediaFileId, fromStart]);

  useEffect(() => {
    if (titleId === null) return undefined;

    let cancelled = false;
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

        const decision = decideSessionRestart(restartsRef.current);

        if (decision.kind === "exhausted") {
          setStartError("Playback stopped after repeated session restarts.");

          return;
        }

        restartsRef.current = decision.nextCount;
        setLaunch((current) => ({
          resumeOverrideMs: positionMs,
          playImmediately: shouldPlay,
          intentAt: nextIntentAt,
          nonce: current.nonce + 1,
        }));
      },
      quality: "auto",
      intentAt: launch.intentAt,
      play: launch.playImmediately,
      session: () => false,
      background: AppState.currentState === "background",
      hdrScreen: hdr,
      platform: "tvos",
      tv4k,
    });

    controllerRef.current?.dispose();
    controllerRef.current = nextController;
    setController(nextController);
    setStartError(null);
    setSegments([]);

    const begin = async () => {
      const args = startArgs({ titleId, episodeId }, mediaFileId, capabilities);
      const started = await startPlay(platform.movies.play, args, server.mediaUrl);

      if (cancelled) return;

      if (Result.isFailure(started)) {
        setStartError(describeFailure(started.failure));

        return;
      }

      const play = started.success;

      setSegments(play.start.file.segments?.filter(visibleSegment) ?? []);

      const startAtMs = launch.resumeOverrideMs ?? (fromStart ? 0 : play.start.resumePositionMs);

      nextController.start(
        PlaySource.Streamed({
          play,
          atMs: startAtMs,
          audioStreamIndex: null,
        }),
      );
    };

    void begin();

    return () => {
      cancelled = true;
      nextController.dispose();

      if (controllerRef.current === nextController) controllerRef.current = null;
    };
  }, [titleId, episodeId, mediaFileId, fromStart, platform, server.mediaUrl, launch]);

  useEffect(() => {
    if (controller === null) return undefined;

    const subscription = AppState.addEventListener("change", (status) => {
      controller.appStateChanged(status);
    });

    return () => subscription.remove();
  }, [controller]);

  const snapshot = useSyncExternalStore(
    (listener) => (controller === null ? () => undefined : controller.subscribe(listener)),
    () => (controller === null ? null : controller.getSnapshot()),
  );

  useEffect(() => {
    if (snapshot !== null && PlayerPhase.$is("Playing")(snapshot.phase)) {
      restartsRef.current = 0;
    }
  }, [snapshot]);

  const portState = useSyncExternalStore(
    (listener) =>
      controller === null ? () => undefined : controller.port.subscribeState(listener),
    () => (controller === null ? null : controller.port.getState()),
  );

  const retry = () => {
    restartsRef.current = 0;
    setStartError(null);
    setLaunch((current) => ({
      resumeOverrideMs: null,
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
          actions={[{ label: "Try again", onPress: retry }]}
        />
      </TvScreen>
    );
  }

  const video = snapshot?.video ?? null;
  const positionMs = (portState?.positionSeconds ?? 0) * 1000;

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
          nativeControls
          contentFit="contain"
          onFirstFrameRender={() => {
            controller?.showedFrame();
          }}
        />
      ) : (
        <TvScreen>
          <TvLoading label="Starting" />
        </TvScreen>
      )}

      {activeSegment !== null && activeSegment.kind !== "credits" && controller !== null ? (
        <View style={styles.skipOverlay}>
          <FocusButton
            label={segmentLabel(activeSegment)}
            preferredFocus
            onPress={() => {
              controller.seek(activeSegment.endMs);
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
  skipOverlay: {
    position: "absolute",
    right: TV_MARGIN_X,
    bottom: 96,
  },
});
