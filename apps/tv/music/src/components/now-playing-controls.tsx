import { REPEAT_LABELS } from "@lar-media/music-core/playback-format";
import type { RepeatMode } from "@lar-media/player/queue-order";
import { FocusIconButton } from "@lar-media/tv-ui/controls";
import type { TvIconName } from "@lar-media/tv-ui/icons";
import { TV_MARGIN_X } from "@lar-media/tv-ui/layout";
import { FOCUS_FILL, useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { useState } from "react";
import { Animated, Pressable, StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { formatClock } from "@/lib/routes";

/** Free margin kept below the Play button at the bottom of Now Playing. */
const CONTROLS_BOTTOM = 60;

/** Distance from the top of the screen to the top of the scrubber hit area (`1080 - 212`). */
export const SCRUBBER_TOP = 868;

/** How far one press left or right on the scrubber moves playback. */
export const SEEK_STEP_MS = 15_000;

const SEEK_ACTIONS = [{ name: "increment" }, { name: "decrement" }];

const PLAY_BUTTON_SIZE = 88;

const SECONDARY_BUTTON_SIZE = 76;

const OUTER_ICON_BLEED = Math.round(SECONDARY_BUTTON_SIZE * 0.25);

const IDLE_PROGRESS_TOP = 1010;

const ACTIVE_DOT_SIZE = 6;

function ToggleIconButton({
  icon,
  active,
  accessibilityLabel,
  onFocus,
  onPress,
}: {
  readonly icon: TvIconName;
  readonly active: boolean;
  readonly accessibilityLabel: string;
  readonly onFocus: () => void;
  readonly onPress: () => void;
}) {
  const theme = useTvTheme();

  return (
    <View style={styles.toggleWrap}>
      <FocusIconButton
        icon={icon}
        size={SECONDARY_BUTTON_SIZE}
        active={active}
        accessibilityLabel={accessibilityLabel}
        onFocus={onFocus}
        onPress={onPress}
      />
      {active ? (
        <View pointerEvents="none" style={[styles.activeDot, { backgroundColor: theme.accent }]} />
      ) : null}
    </View>
  );
}

/** Props for `NowPlayingControls`. */
export interface NowPlayingControlsProps {
  readonly opacity: Animated.Value;
  readonly positionMs: number;
  readonly durationMs: number;
  readonly playing: boolean;
  /**
   * Moves focus to Play as it turns true. tvOS gives a new screen's first focus to its topmost
   * control and drops a request made before that, so the screen sets this once focus has arrived.
   */
  readonly focusPlay: boolean;
  readonly shuffle: boolean;
  readonly repeat: RepeatMode;
  readonly lyricsActive: boolean;
  readonly showLyricsButton: boolean;
  readonly queueActive: boolean;
  readonly onScrubberFocusChange: (focused: boolean) => void;
  readonly onFocusAny: () => void;
  readonly onTogglePlay: () => void;
  readonly onSeekBy: (deltaMs: number) => void;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
  readonly onToggleShuffle: () => void;
  readonly onCycleRepeat: () => void;
  readonly onToggleLyrics: () => void;
  readonly onToggleQueue: () => void;
}

/**
 * Full-width focusable scrubber, transport row, and idle hairline progress bar for Now Playing.
 */
export function NowPlayingControls({
  opacity,
  positionMs,
  durationMs,
  playing,
  focusPlay,
  shuffle,
  repeat,
  lyricsActive,
  showLyricsButton,
  queueActive,
  onScrubberFocusChange,
  onFocusAny,
  onTogglePlay,
  onSeekBy,
  onPrevious,
  onNext,
  onToggleShuffle,
  onCycleRepeat,
  onToggleLyrics,
  onToggleQueue,
}: NowPlayingControlsProps) {
  const theme = useTvTheme();
  const [scrubberFocused, setScrubberFocused] = useState(false);

  const fraction = durationMs > 0 ? Math.min(1, Math.max(0, positionMs / durationMs)) : 0;
  const percent = `${Math.round(fraction * 1000) / 10}%` as const;
  const idleOpacity = opacity.interpolate({ inputRange: [0, 1], outputRange: [1, 0] });

  return (
    <>
      <Animated.View pointerEvents="none" style={[styles.idleTrack, { opacity: idleOpacity }]}>
        <View style={[styles.fill, { backgroundColor: theme.accent, width: percent }]} />
      </Animated.View>

      <Animated.View style={[styles.wrap, { opacity }]}>
        <TVFocusGuideView trapFocusLeft trapFocusRight>
          <Pressable
            accessibilityRole="adjustable"
            accessibilityLabel={`Playback position ${formatClock(positionMs)} of ${formatClock(durationMs)}`}
            accessibilityActions={SEEK_ACTIONS}
            onAccessibilityAction={({ nativeEvent }) =>
              onSeekBy(nativeEvent.actionName === "increment" ? SEEK_STEP_MS : -SEEK_STEP_MS)
            }
            onFocus={() => {
              setScrubberFocused(true);
              onScrubberFocusChange(true);
              onFocusAny();
            }}
            onBlur={() => {
              setScrubberFocused(false);
              onScrubberFocusChange(false);
            }}
            onPress={onTogglePlay}
            style={styles.scrubberHit}
          >
            <View style={[styles.track, scrubberFocused ? styles.trackFocused : undefined]}>
              <View style={[styles.fill, { backgroundColor: theme.accent, width: percent }]} />
            </View>
            {scrubberFocused ? <View style={[styles.knob, { left: percent }]} /> : null}
          </Pressable>
        </TVFocusGuideView>

        <View style={styles.times}>
          <Text style={[TYPE.mono, { color: scrubberFocused ? theme.text : theme.textSubtle }]}>
            {formatClock(positionMs)}
          </Text>
          <Text style={[TYPE.mono, { color: scrubberFocused ? theme.text : theme.textSubtle }]}>
            {formatClock(durationMs)}
          </Text>
        </View>

        <TVFocusGuideView autoFocus style={styles.transport}>
          <View style={styles.leftGroup}>
            <ToggleIconButton
              icon="shuffle"
              active={shuffle}
              accessibilityLabel={shuffle ? "Shuffle on" : "Shuffle off"}
              onFocus={onFocusAny}
              onPress={onToggleShuffle}
            />
            <ToggleIconButton
              icon={repeat === "one" ? "repeat-1" : "repeat"}
              active={repeat !== "off"}
              accessibilityLabel={REPEAT_LABELS[repeat]}
              onFocus={onFocusAny}
              onPress={onCycleRepeat}
            />
          </View>

          <View style={styles.centerGroup}>
            <FocusIconButton
              icon="skip-back"
              size={SECONDARY_BUTTON_SIZE}
              accessibilityLabel="Previous track"
              onFocus={onFocusAny}
              onPress={onPrevious}
            />
            <FocusIconButton
              icon={playing ? "pause" : "play"}
              size={PLAY_BUTTON_SIZE}
              rank="primary"
              preferredFocus={focusPlay}
              accessibilityLabel={playing ? "Pause" : "Play"}
              onFocus={onFocusAny}
              onPress={onTogglePlay}
            />
            <FocusIconButton
              icon="skip-forward"
              size={SECONDARY_BUTTON_SIZE}
              accessibilityLabel="Next track"
              onFocus={onFocusAny}
              onPress={onNext}
            />
          </View>

          <View style={styles.rightGroup}>
            {showLyricsButton ? (
              <ToggleIconButton
                icon="lyrics"
                active={lyricsActive}
                accessibilityLabel={lyricsActive ? "Hide lyrics" : "Show lyrics"}
                onFocus={onFocusAny}
                onPress={onToggleLyrics}
              />
            ) : null}
            <ToggleIconButton
              icon="queue"
              active={queueActive}
              accessibilityLabel={queueActive ? "Hide queue" : "Show queue"}
              onFocus={onFocusAny}
              onPress={onToggleQueue}
            />
          </View>
        </TVFocusGuideView>
      </Animated.View>
    </>
  );
}

const styles = StyleSheet.create({
  idleTrack: {
    position: "absolute",
    top: IDLE_PROGRESS_TOP,
    left: TV_MARGIN_X,
    right: TV_MARGIN_X,
    height: 4,
    borderRadius: 2,
    overflow: "hidden",
    backgroundColor: "rgba(255,255,255,0.22)",
  },
  wrap: {
    position: "absolute",
    left: TV_MARGIN_X,
    right: TV_MARGIN_X,
    bottom: CONTROLS_BOTTOM,
  },
  scrubberHit: {
    height: 24,
    justifyContent: "center",
  },
  track: {
    height: 6,
    borderRadius: 3,
    overflow: "hidden",
    backgroundColor: "rgba(255,255,255,0.22)",
  },
  trackFocused: {
    height: 12,
    borderRadius: 6,
  },
  fill: {
    height: "100%",
  },
  knob: {
    position: "absolute",
    width: 24,
    height: 24,
    borderRadius: 12,
    marginLeft: -12,
    backgroundColor: FOCUS_FILL,
    shadowColor: "#000000",
    shadowOpacity: 0.55,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
  },
  times: {
    marginTop: 2,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  transport: {
    marginTop: 4,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  leftGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-start",
    gap: 8,
    marginLeft: -OUTER_ICON_BLEED,
  },
  centerGroup: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 24,
  },
  rightGroup: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: 8,
    marginRight: -OUTER_ICON_BLEED,
  },
  toggleWrap: {
    alignItems: "center",
  },
  activeDot: {
    position: "absolute",
    bottom: 2,
    width: ACTIVE_DOT_SIZE,
    height: ACTIVE_DOT_SIZE,
    borderRadius: ACTIVE_DOT_SIZE / 2,
  },
});
