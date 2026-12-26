import { TvGradient } from "@lar-media/tv-ui/backdrop";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { StyleSheet } from "react-native";

const SCRIM_LEFT = 600;

/**
 * Horizontal background scrim behind right-column lists, fading from transparent at `x = 600` to
 * 55% opacity at `x = 900` and holding through the right edge so durations stay readable over pale
 * artwork.
 */
export function ListBackdropScrim() {
  const { bg } = useTvTheme();

  return (
    <TvGradient
      direction="horizontal"
      style={styles.scrim}
      stops={[
        { offset: "0%", color: bg, opacity: 0 },
        { offset: "22.73%", color: bg, opacity: 0.55 },
        { offset: "100%", color: bg, opacity: 0.55 },
      ]}
    />
  );
}

const FADE_HEIGHT = 56;

/** Space under a list's last row, which keeps it clear of `ListEndFade`. */
export const LIST_END_ROOM = 72;

/** Sinks a list into the ground at the bottom of the screen, so a row cut short reads as more. */
export function ListEndFade() {
  const { bg } = useTvTheme();

  return (
    <TvGradient
      direction="vertical"
      style={styles.end}
      stops={[
        { offset: "0%", color: bg, opacity: 0 },
        { offset: "100%", color: bg, opacity: 0.92 },
      ]}
    />
  );
}

const styles = StyleSheet.create({
  scrim: {
    left: SCRIM_LEFT,
  },
  end: {
    top: "auto",
    height: FADE_HEIGHT,
  },
});
