import { useSubtitleCues } from "@lar-media/movies-core/player/subtitle-cues";
import { cuesAt } from "@lar-media/movies-core/player/webvtt";
import type { PlaybackPreferences } from "@lar-media/movies-core/preferences";
import { TV_MARGIN_Y } from "@lar-media/tv-ui/layout";
import { StyleSheet, Text, View } from "react-native";

/** Props for `SubtitleOverlay`. */
export interface SubtitleOverlayProps {
  /** The WebVTT URL of the text track shown, or null for none. */
  readonly url: string | null;
  readonly style: PlaybackPreferences["subtitleStyle"];
  readonly positionSeconds: number;
  readonly delayMs: number;
  /** The system player's bar is up, so the subtitles sit above it. */
  readonly raised: boolean;
}

/** The subtitles showing now, in the look saved in the person's account. */
export function SubtitleOverlay({
  url,
  style,
  positionSeconds,
  delayMs,
  raised,
}: SubtitleOverlayProps) {
  const showing = cuesAt(useSubtitleCues(url), positionSeconds, delayMs);

  if (showing.length === 0) return null;

  return (
    <View pointerEvents="none" style={[styles.place, raised ? styles.raised : undefined]}>
      <View style={[styles.cues, style.backdrop === "box" ? styles.box : undefined]}>
        {showing.flatMap((cue, place) =>
          cue.lines.map((spans, line) => (
            <Text
              key={`${String(cue.start)}-${String(place)}-${String(line)}`}
              style={[
                styles.line,
                styles[style.size],
                style.color === "yellow" ? styles.yellow : undefined,
                style.backdrop === "shadow" ? styles.shadow : undefined,
              ]}
            >
              {spans.map((span, index) => (
                <Text key={String(index)} style={span.italic ? styles.italic : undefined}>
                  {span.text}
                </Text>
              ))}
            </Text>
          )),
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  // The sides leave room for the skip button.
  place: {
    position: "absolute",
    left: 340,
    right: 340,
    bottom: TV_MARGIN_Y,
    alignItems: "center",
  },
  raised: {
    bottom: 300,
  },
  cues: {
    alignItems: "center",
  },
  box: {
    paddingHorizontal: 20,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: "rgba(0,0,0,0.6)",
  },
  // The system's typeface, since Inter Tight comes without the italics subtitles use.
  line: {
    color: "#ffffff",
    fontWeight: "600",
    textAlign: "center",
  },
  small: {
    fontSize: 42,
    lineHeight: 52,
  },
  medium: {
    fontSize: 54,
    lineHeight: 66,
  },
  large: {
    fontSize: 68,
    lineHeight: 82,
  },
  yellow: {
    color: "#fde047",
  },
  shadow: {
    textShadowColor: "#000000",
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 8,
  },
  italic: {
    fontStyle: "italic",
  },
});
