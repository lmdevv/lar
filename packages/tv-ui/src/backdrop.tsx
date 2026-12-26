/**
 * Artwork behind a whole screen, and the scrims that keep text over it readable.
 */
import { Image } from "expo-image";
import { useId } from "react";
import { StyleSheet, View } from "react-native";
import type { StyleProp, ViewStyle } from "react-native";
import Svg, { Defs, LinearGradient, Rect, Stop } from "react-native-svg";

import { useTvTheme } from "./theme";

/** Single color stop in a `TvGradient`. */
export interface TvGradientStop {
  readonly offset: string;
  readonly color: string;
  readonly opacity: number;
}

/** Props for `TvGradient`. */
export interface TvGradientProps {
  readonly direction: "vertical" | "horizontal";
  readonly stops: ReadonlyArray<TvGradientStop>;
  readonly style?: StyleProp<ViewStyle>;
}

/** A scrim between two edges. It never takes focus. */
export function TvGradient({ direction, stops, style }: TvGradientProps) {
  const rawId = useId();
  const gradientId = `tvgrad${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;

  const x2 = direction === "horizontal" ? "100%" : "0%";
  const y2 = direction === "vertical" ? "100%" : "0%";

  return (
    <View pointerEvents="none" collapsable={false} style={[styles.fill, style]}>
      <Svg width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
        <Defs>
          <LinearGradient id={gradientId} x1="0%" y1="0%" x2={x2} y2={y2}>
            {stops.map((stop, index) => (
              <Stop
                key={index}
                offset={stop.offset}
                stopColor={stop.color}
                stopOpacity={stop.opacity}
              />
            ))}
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={100} height={100} fill={`url(#${gradientId})`} />
      </Svg>
    </View>
  );
}

const FADE_MS = 420;

const ACROSS = {
  stage: [
    ["0%", 0.86],
    ["30%", 0.76],
    ["44%", 0.56],
    ["58%", 0.18],
    ["70%", 0],
  ],
  full: [
    ["0%", 0.84],
    ["30%", 0.7],
    ["44%", 0.35],
    ["58%", 0],
  ],
} as const satisfies Record<string, ReadonlyArray<readonly [offset: string, opacity: number]>>;

const DOWN = {
  stage: [
    ["0%", 0.4],
    ["13%", 0.06],
    ["40%", 0],
    ["58%", 0.5],
    ["76%", 0.92],
    ["100%", 1],
  ],
  full: [
    ["0%", 0.2],
    ["13%", 0],
    ["60%", 0],
    ["80%", 0.35],
    ["100%", 0.75],
  ],
} as const satisfies Record<string, ReadonlyArray<readonly [offset: string, opacity: number]>>;

/** Props for `TvArtBackdrop`. */
export interface TvArtBackdropProps {
  readonly imageUrl: string | undefined;
  /** `stage` fades to the ground where shelves begin; `full` stays visible to the bottom. */
  readonly extent: "stage" | "full";
}

/**
 * A title's artwork from edge to edge, darkest where text and shelves sit. A new `imageUrl`
 * crossfades from the one before it.
 */
export function TvArtBackdrop({ imageUrl, extent }: TvArtBackdropProps) {
  const { bg } = useTvTheme();

  return (
    <View pointerEvents="none" collapsable={false} style={styles.fill}>
      {imageUrl === undefined ? null : (
        <Image
          source={{ uri: imageUrl }}
          style={styles.fill}
          contentFit="cover"
          contentPosition="top"
          transition={FADE_MS}
        />
      )}
      <TvGradient
        direction="horizontal"
        stops={ACROSS[extent].map(([offset, opacity]) => ({ offset, opacity, color: bg }))}
      />
      <TvGradient
        direction="vertical"
        stops={DOWN[extent].map(([offset, opacity]) => ({ offset, opacity, color: bg }))}
      />
    </View>
  );
}

/** Props for `TvAmbientBackdrop`. */
export interface TvAmbientBackdropProps {
  readonly imageUrl: string | undefined;
  /** How far the colours sink into the ground, 0 to 1. */
  readonly dim?: number | undefined;
}

/** The colours of an artwork as a dim, blurred ground. A new `imageUrl` crossfades. */
export function TvAmbientBackdrop({ imageUrl, dim = 0.62 }: TvAmbientBackdropProps) {
  const theme = useTvTheme();

  return (
    <View pointerEvents="none" collapsable={false} style={styles.fill}>
      {imageUrl === undefined ? null : (
        <Image
          source={{ uri: imageUrl }}
          blurRadius={90}
          contentFit="cover"
          transition={FADE_MS}
          style={styles.ambientArt}
        />
      )}
      <View
        collapsable={false}
        style={[styles.fill, { backgroundColor: theme.bg, opacity: dim }]}
      />
      <TvGradient
        direction="vertical"
        stops={[
          { offset: "0%", color: theme.bg, opacity: 0 },
          { offset: "55%", color: theme.bg, opacity: 0.4 },
          { offset: "100%", color: theme.bg, opacity: 0.94 },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    overflow: "hidden",
  },
  ambientArt: {
    position: "absolute",
    top: -600,
    right: -600,
    bottom: -600,
    left: -600,
  },
});
