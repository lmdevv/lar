/**
 * Artwork to browse: one focusable piece, and the horizontal shelf that holds many.
 */
import { Image } from "expo-image";
import type { ReactNode } from "react";
import {
  Animated,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  TVFocusGuideView,
  View,
} from "react-native";

import { FocusButton } from "./controls";
import { TvGradient } from "./backdrop";
import { ArtCube } from "./cube";
import type { CubeCovers } from "./cube";
import { useFocusLift } from "./focus";
import { TV_MARGIN_X } from "./layout";
import { useTvTheme } from "./theme";
import { TYPE } from "./type";

/** The space around artwork that its lift and focus ring need inside a list, which clips. */
export const ART_BLEED = 28;

const ART_RADIUS = 8;

/** How much the longer side of focused artwork grows, whatever its size. */
const LIFT = 24;

const RING_WIDTH = 4;

const INSIDE_SCRIM = [
  { offset: "0%", color: "#000000", opacity: 0 },
  { offset: "100%", color: "#000000", opacity: 0.82 },
] as const;

/** Props for `FocusArt`. */
export interface FocusArtProps {
  /** Names the artwork, on screen when it has a caption or no image. */
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly imageUrl: string | undefined;
  readonly width: number;
  readonly height: number;
  /** Prints the title and subtitle `below` the artwork, or the title `inside` its lower edge. */
  readonly caption?: "below" | "inside" | undefined;
  /** Cuts the artwork to a circle, for a person. */
  readonly round?: boolean | undefined;
  /** Draws a cube of these covers in place of the image, for a collection. */
  readonly covers?: CubeCovers | null | undefined;
  /** How much is watched, 0 to 1. */
  readonly progress?: number | null | undefined;
  readonly preferredFocus?: boolean | undefined;
  readonly accessibilityLabel?: string | undefined;
  readonly onPress: () => void;
  readonly onFocus?: (() => void) | undefined;
  readonly onBlur?: (() => void) | undefined;
}

/** A poster, still, cover, or portrait that lifts inside a white ring on focus. */
export function FocusArt({
  title,
  subtitle,
  imageUrl,
  width,
  height,
  caption,
  round = false,
  covers = null,
  progress = null,
  preferredFocus = false,
  accessibilityLabel,
  onPress,
  onFocus,
  onBlur,
}: FocusArtProps) {
  const theme = useTvTheme();

  const { focused, scale, focusProps } = useFocusLift(1 + LIFT / Math.max(width, height), {
    preferred: preferredFocus,
    onFocus,
    onBlur,
  });

  const borderRadius = round ? width / 2 : ART_RADIUS;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={
        accessibilityLabel ?? (subtitle === undefined ? title : `${title}, ${subtitle}`)
      }
      onPress={onPress}
      style={{ width }}
      {...focusProps}
    >
      {covers === null ? (
        <Animated.View
          style={[
            focused ? styles.lifted : undefined,
            { width, height, borderRadius, transform: [{ scale }] },
          ]}
        >
          <View style={[styles.art, { borderRadius, backgroundColor: theme.surface }]}>
            {imageUrl === undefined ? (
              <Text
                style={[TYPE.row, styles.missing, { color: theme.textMuted }]}
                numberOfLines={4}
              >
                {title}
              </Text>
            ) : (
              <Image source={{ uri: imageUrl }} style={styles.image} contentFit="cover" />
            )}
            {caption === "inside" ? (
              <>
                <TvGradient direction="vertical" stops={INSIDE_SCRIM} style={styles.insideScrim} />
                <Text style={[TYPE.caption, styles.inside]} numberOfLines={1}>
                  {title}
                </Text>
              </>
            ) : null}
            {progress === null || progress <= 0 ? null : (
              <View style={styles.track}>
                <View
                  style={[
                    styles.played,
                    {
                      backgroundColor: theme.accent,
                      width: `${Math.min(100, Math.max(3, progress * 100))}%`,
                    },
                  ]}
                />
              </View>
            )}
          </View>
          {focused ? (
            <View
              pointerEvents="none"
              collapsable={false}
              style={[styles.ring, { borderRadius: borderRadius + RING_WIDTH }]}
            />
          ) : null}
        </Animated.View>
      ) : (
        <Animated.View style={{ transform: [{ scale }] }}>
          <ArtCube covers={covers} size={height} focused={focused} />
        </Animated.View>
      )}

      {caption === "below" ? (
        <View style={round ? styles.captionCentered : styles.caption}>
          <Text
            style={[TYPE.label, focused ? undefined : styles.resting, { color: theme.text }]}
            numberOfLines={1}
          >
            {title}
          </Text>
          {subtitle === undefined ? null : (
            <Text style={[TYPE.caption, { color: theme.textMuted }]} numberOfLines={1}>
              {subtitle}
            </Text>
          )}
        </View>
      ) : null}
    </Pressable>
  );
}

/** Props for `FocusShelf`. */
export interface FocusShelfProps<Item> {
  readonly title?: string | undefined;
  readonly items: ReadonlyArray<Item>;
  readonly keyExtractor: (item: Item) => string;
  readonly renderItem: (item: Item, index: number) => ReactNode;
  /** The shelf's distance from the top of its scroll view, once it is laid out. */
  readonly onOffset?: ((y: number) => void) | undefined;
  /** Loads the items that failed to follow these, offered at the row's end. */
  readonly onRetryMore?: (() => void) | undefined;
}

/** A titled row of artwork from margin to screen edge. Focus returns to the item it left. */
export function FocusShelf<Item>({
  title,
  items,
  keyExtractor,
  renderItem,
  onOffset,
  onRetryMore,
}: FocusShelfProps<Item>) {
  const theme = useTvTheme();

  if (items.length === 0 && onRetryMore === undefined) return null;

  return (
    <View onLayout={(event) => onOffset?.(event.nativeEvent.layout.y)}>
      {title === undefined ? null : (
        <Text style={[TYPE.heading, styles.shelfTitle, { color: theme.text }]}>{title}</Text>
      )}
      <TVFocusGuideView autoFocus>
        <FlatList
          horizontal
          data={items}
          keyExtractor={keyExtractor}
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.shelf}
          renderItem={({ item, index }) => <>{renderItem(item, index)}</>}
          ListFooterComponentStyle={styles.shelfEnd}
          ListFooterComponent={
            onRetryMore === undefined ? undefined : (
              <FocusButton label="Try loading more" onPress={onRetryMore} />
            )
          }
        />
      </TVFocusGuideView>
    </View>
  );
}

const styles = StyleSheet.create({
  lifted: {
    shadowColor: "#000000",
    shadowOpacity: 0.6,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 6 },
  },
  art: {
    flex: 1,
    overflow: "hidden",
    justifyContent: "flex-end",
  },
  image: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  missing: {
    padding: 20,
  },
  insideScrim: {
    top: "45%",
  },
  inside: {
    marginHorizontal: 18,
    marginBottom: 12,
    color: "#ffffff",
  },
  ring: {
    position: "absolute",
    top: -RING_WIDTH,
    right: -RING_WIDTH,
    bottom: -RING_WIDTH,
    left: -RING_WIDTH,
    borderWidth: RING_WIDTH,
    borderColor: "#ffffff",
  },
  track: {
    height: 6,
    backgroundColor: "rgba(255,255,255,0.3)",
  },
  played: {
    height: 6,
  },
  caption: {
    marginTop: 24,
  },
  captionCentered: {
    marginTop: 24,
    alignItems: "center",
  },
  resting: {
    opacity: 0.86,
  },
  shelfTitle: {
    marginTop: 10,
    marginLeft: TV_MARGIN_X,
    marginBottom: -4,
  },
  shelfEnd: {
    justifyContent: "center",
  },
  shelf: {
    paddingHorizontal: TV_MARGIN_X,
    paddingVertical: ART_BLEED,
    gap: 32,
  },
});
