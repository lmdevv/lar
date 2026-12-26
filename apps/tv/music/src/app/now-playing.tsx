import { playsOn } from "@lar-media/music-core/playback-format";
import { lyricsAnswer, lyricsOffer } from "@lar-media/player/lyrics";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { TvAmbientBackdrop } from "@lar-media/tv-ui/backdrop";
import { FocusButton } from "@lar-media/tv-ui/controls";
import { TvIcon } from "@lar-media/tv-ui/icons";
import { TV_MARGIN_X, TvLoading, TvMessage, TvScreen } from "@lar-media/tv-ui/layout";
import { useTvRemote } from "@lar-media/tv-ui/remote";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { Image } from "expo-image";
import { useKeepAwake } from "expo-keep-awake";
import { router, usePathname } from "expo-router";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Animated, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { ListBackdropScrim } from "@/components/list-scrim";
import { NowPlayingControls, SCRUBBER_TOP, SEEK_STEP_MS } from "@/components/now-playing-controls";
import { NowPlayingLyrics, NowPlayingQueue } from "@/components/now-playing-stage";
import { useTvPlayer, useTvPosition } from "@/player/tv-player";

const IDLE_FADE_MS = 5_000;

const WAKE_GUARD_MS = 150;

const COVER_TOP = 110;

const COVER_RADIUS = 12;

const HERO_COVER_SIZE = 720;

const PANEL_COVER_SIZE = 520;

const STAGE_BOTTOM_MARGIN = 1080 - SCRUBBER_TOP;

type RightPanel = "lyrics" | "queue" | "none";

/** Holds off the screen saver while it is mounted. */
function KeepAwake() {
  useKeepAwake();

  return null;
}

/** Full-screen Now Playing view with ambient backdrop, synced lyrics, Up Next, and auto-fading controls. */
export default function NowPlayingRoute() {
  const theme = useTvTheme();
  const platform = usePlatform();
  const pathname = usePathname();
  const isFocused = pathname === "/now-playing";

  const {
    nowPlaying,
    status,
    queue,
    index,
    shuffle,
    repeat,
    error,
    queueError,
    toggle,
    next,
    previous,
    seekBy,
    jump,
    toggleShuffle,
    cycleRepeat,
    retry,
    retryQueue,
  } = useTvPlayer();

  const { positionMs, durationMs } = useTvPosition();
  const [panel, setPanel] = useState<RightPanel>("lyrics");
  const [lyricsFit, setLyricsFit] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [focusArrived, setFocusArrived] = useState(false);

  const controlsOpacity = useRef(new Animated.Value(1)).current;
  const controlsVisibleRef = useRef(true);
  const wokeAtRef = useRef(0);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrubberFocusedRef = useRef(false);
  const playing = playsOn(status);
  const playingRef = useRef(playing);

  playingRef.current = playing;

  const lyricsQuery = usePlatformQuery(
    platform.music.lyrics.get,
    ...(nowPlaying === null ? (["skip"] as const) : ([{ trackId: nowPlaying.trackId }] as const)),
  );

  const clearIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const scheduleIdleFade = useCallback(() => {
    clearIdleTimer();

    if (!playingRef.current || !isFocused) return;

    idleTimerRef.current = setTimeout(() => {
      controlsVisibleRef.current = false;
      setControlsVisible(false);
    }, IDLE_FADE_MS);
  }, [clearIdleTimer, isFocused]);

  const wakeControls = useCallback(() => {
    if (!controlsVisibleRef.current) {
      wokeAtRef.current = Date.now();
      controlsVisibleRef.current = true;
      setControlsVisible(true);
    }

    scheduleIdleFade();
  }, [scheduleIdleFade]);

  const handleFocus = useCallback(() => {
    setFocusArrived(true);
    wakeControls();
  }, [wakeControls]);

  const runIfAwake = useCallback(
    (action: () => void) => {
      if (!controlsVisibleRef.current) {
        wakeControls();

        return;
      }

      if (Date.now() - wokeAtRef.current < WAKE_GUARD_MS) return;

      wakeControls();
      action();
    },
    [wakeControls],
  );

  useEffect(() => {
    if (!playing || !isFocused) {
      clearIdleTimer();
      controlsVisibleRef.current = true;
      setControlsVisible(true);

      return undefined;
    }

    if (controlsVisibleRef.current) scheduleIdleFade();

    return clearIdleTimer;
  }, [playing, isFocused, scheduleIdleFade, clearIdleTimer]);

  useEffect(() => {
    const animation = Animated.timing(controlsOpacity, {
      toValue: controlsVisible ? 1 : 0,
      duration: controlsVisible ? 200 : 550,
      useNativeDriver: true,
    });

    animation.start();

    return () => animation.stop();
  }, [controlsVisible, controlsOpacity]);

  useTvRemote({
    enabled: isFocused,
    onPlayPause: wakeControls,
    onLeft: () => {
      if (scrubberFocusedRef.current) {
        runIfAwake(() => seekBy(-SEEK_STEP_MS));
      } else {
        wakeControls();
      }
    },
    onRight: () => {
      if (scrubberFocusedRef.current) {
        runIfAwake(() => seekBy(SEEK_STEP_MS));
      } else {
        wakeControls();
      }
    },
    onUp: wakeControls,
    onDown: wakeControls,
    onSelect: wakeControls,
    onMenu: wakeControls,
  });

  const upNext = useMemo(() => (index >= 0 ? queue.slice(index + 1) : queue), [queue, index]);

  const activeError = queueError ?? error;
  const retryActiveError = queueError !== null ? retryQueue : retry;

  if (nowPlaying === null) {
    if (activeError !== null) {
      return (
        <TvScreen>
          <TvMessage
            title="Playback did not start"
            description={activeError}
            actions={[{ label: "Try again", onPress: retryActiveError }]}
          />
        </TvScreen>
      );
    }

    if (status === "loading") {
      return (
        <TvScreen>
          <TvLoading label="Loading queue" />
        </TvScreen>
      );
    }

    return (
      <TvScreen>
        <TvMessage
          title="Nothing playing"
          description="Pick an album, playlist, or song to start listening."
          actions={[{ label: "Go back", onPress: () => router.back() }]}
        />
      </TvScreen>
    );
  }

  const answer = lyricsAnswer(lyricsQuery);
  const offer = lyricsOffer(answer);

  const hasFallbackLyrics =
    answer !== "loading" &&
    answer !== "failed" &&
    answer.status === "pending" &&
    answer.fallback?.body.type === "plain";

  const showable =
    offer === "loading" && !hasFallbackLyrics ? null : offer !== "none" && offer !== "instrumental";

  // While a song's lyrics are looked up, the screen keeps the shape the last song gave it.
  if (showable !== null && showable !== lyricsFit) setLyricsFit(showable);

  const lyricsAvailable = showable ?? lyricsFit;

  const showingLyrics = panel === "lyrics" && lyricsAvailable;
  const showingQueue = panel === "queue";
  const hasRightPanel = showingLyrics || showingQueue;
  const coverSize = hasRightPanel ? PANEL_COVER_SIZE : HERO_COVER_SIZE;

  const currentQueueArtUrl =
    index >= 0 ? (queue[index]?.artUrl ?? nowPlaying.artUrl) : nowPlaying.artUrl;

  return (
    <TvScreen>
      <TvAmbientBackdrop imageUrl={nowPlaying.artUrl ?? undefined} dim={0.5} />
      {showingQueue ? <ListBackdropScrim /> : null}

      <View style={styles.stage}>
        <View style={[styles.leftColumn, { width: coverSize }]}>
          <View style={[styles.coverShadow, { width: coverSize, height: coverSize }]}>
            <View
              style={[
                styles.coverWrap,
                { width: coverSize, height: coverSize, backgroundColor: theme.surface },
              ]}
            >
              {nowPlaying.artUrl === null ? (
                <TvIcon name="music" color={theme.textSubtle} size={112} />
              ) : (
                <Image
                  source={{ uri: nowPlaying.artUrl }}
                  style={styles.cover}
                  contentFit="cover"
                />
              )}
            </View>
          </View>

          {hasRightPanel ? (
            <View style={styles.underCover}>
              <Text
                style={[TYPE.title, { color: theme.text }]}
                numberOfLines={1}
                adjustsFontSizeToFit
                minimumFontScale={0.65}
              >
                {nowPlaying.title}
              </Text>
              <Text
                style={[TYPE.heading, styles.underArtist, { color: theme.textMuted }]}
                numberOfLines={1}
              >
                {nowPlaying.artist}
              </Text>
            </View>
          ) : null}
        </View>

        {showingLyrics ? (
          <NowPlayingLyrics
            trackId={nowPlaying.trackId}
            answer={answer}
            positionMs={positionMs}
            onRetry={lyricsQuery.status === "error" ? lyricsQuery.retry : undefined}
            onInteract={handleFocus}
          />
        ) : showingQueue ? (
          <NowPlayingQueue
            items={upNext}
            currentArtist={nowPlaying.artist}
            currentArtUrl={currentQueueArtUrl}
            startPosition={index >= 0 ? index + 2 : 1}
            onJump={(itemId) => {
              runIfAwake(() => {
                void jump(itemId);
              });
            }}
            onInteract={wakeControls}
          />
        ) : (
          <View style={styles.heroColumn}>
            <Text
              style={[TYPE.hero, { color: theme.text }]}
              numberOfLines={2}
              adjustsFontSizeToFit
              minimumFontScale={0.65}
            >
              {nowPlaying.title}
            </Text>
            <Text
              style={[TYPE.heading, styles.heroArtist, { color: theme.textMuted }]}
              numberOfLines={1}
            >
              {nowPlaying.artist}
            </Text>
            {nowPlaying.album === "" ? null : (
              <Text
                style={[TYPE.meta, styles.heroAlbum, { color: theme.textSubtle }]}
                numberOfLines={1}
              >
                {nowPlaying.album}
              </Text>
            )}
          </View>
        )}
      </View>

      {playing ? <KeepAwake /> : null}

      {activeError === null ? null : (
        <TVFocusGuideView autoFocus style={styles.errorRow}>
          <Text style={[TYPE.meta, styles.errorText, { color: theme.danger }]} numberOfLines={1}>
            {activeError}
          </Text>
          <FocusButton label="Try again" onPress={retryActiveError} />
        </TVFocusGuideView>
      )}

      <NowPlayingControls
        opacity={controlsOpacity}
        positionMs={positionMs}
        durationMs={durationMs}
        playing={playing}
        shuffle={shuffle}
        repeat={repeat}
        lyricsActive={panel === "lyrics"}
        showLyricsButton={offer !== "none" && offer !== "instrumental"}
        queueActive={showingQueue}
        onScrubberFocusChange={(focused) => {
          scrubberFocusedRef.current = focused;
        }}
        focusPlay={focusArrived}
        onFocusAny={handleFocus}
        onTogglePlay={() => {
          runIfAwake(() => {
            void toggle();
          });
        }}
        onSeekBy={(deltaMs) => {
          wakeControls();
          seekBy(deltaMs);
        }}
        onPrevious={() => {
          runIfAwake(() => {
            void previous();
          });
        }}
        onNext={() => {
          runIfAwake(() => {
            void next();
          });
        }}
        onToggleShuffle={() => {
          runIfAwake(() => {
            void toggleShuffle();
          });
        }}
        onCycleRepeat={() => {
          runIfAwake(() => {
            void cycleRepeat();
          });
        }}
        onToggleLyrics={() => {
          runIfAwake(() => {
            setPanel((current) => (current === "lyrics" ? "none" : "lyrics"));
          });
        }}
        onToggleQueue={() => {
          runIfAwake(() => {
            setPanel((current) => (current === "queue" ? "none" : "queue"));
          });
        }}
      />
    </TvScreen>
  );
}

const styles = StyleSheet.create({
  stage: {
    flex: 1,
    flexDirection: "row",
    marginBottom: STAGE_BOTTOM_MARGIN,
  },
  leftColumn: {
    marginLeft: TV_MARGIN_X,
    paddingTop: COVER_TOP,
  },
  coverShadow: {
    borderRadius: COVER_RADIUS,
    shadowColor: "#000000",
    shadowOpacity: 0.62,
    shadowRadius: 44,
    shadowOffset: { width: 0, height: 24 },
  },
  coverWrap: {
    borderRadius: COVER_RADIUS,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  cover: {
    width: "100%",
    height: "100%",
  },
  underCover: {
    marginTop: 20,
  },
  underArtist: {
    marginTop: 6,
  },
  heroColumn: {
    flex: 1,
    marginLeft: 100,
    marginRight: TV_MARGIN_X,
    marginTop: COVER_TOP,
    height: HERO_COVER_SIZE,
    justifyContent: "flex-end",
  },
  heroArtist: {
    marginTop: 14,
  },
  heroAlbum: {
    marginTop: 8,
  },
  // The strip above the cover, which every layout of this screen leaves empty.
  errorRow: {
    position: "absolute",
    left: TV_MARGIN_X,
    right: TV_MARGIN_X,
    bottom: 1080 - COVER_TOP + 12,
    flexDirection: "row",
    alignItems: "center",
    gap: 12,
  },
  errorText: {
    flexShrink: 1,
  },
});
