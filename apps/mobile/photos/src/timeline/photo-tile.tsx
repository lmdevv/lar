import type { Tile } from "@lar-media/photos-core/tile";
import { lengthOf, nameOfTile } from "@lar-media/photos-core/tile-words";
import { Image } from "expo-image";
import { memo, useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { usePicture } from "@/library/pictures";
import { useThemeColor } from "@/lib/theme-color";

import type { Gate } from "./gate";

/** The narrowest tile with room for more than its picture and a heart. */
const ROOM_FOR_MARKS = 60;

const styles = StyleSheet.create({
  tile: { position: "absolute", overflow: "hidden" },
  fill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 },
  center: { flex: 1, alignItems: "center", justifyContent: "center" },
  sign: { width: 24, height: 24 },
  mark: {
    width: 14,
    height: 14,
    shadowColor: "#000000",
    shadowOpacity: 0.5,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 0 },
  },
  start: { position: "absolute", left: 5, bottom: 5 },
  end: { position: "absolute", right: 5, bottom: 5 },
  length: {
    position: "absolute",
    right: 5,
    bottom: 3,
    fontFamily: "InterTight-SemiBold",
    fontSize: 13,
    lineHeight: 17,
    fontVariant: ["tabular-nums"],
    textShadowColor: "#000000a0",
    textShadowRadius: 3,
    textShadowOffset: { width: 0, height: 0 },
  },
});

/** A system symbol, which iOS draws without a picture of its own. */
function Mark({
  symbol,
  color,
  style,
}: {
  readonly symbol: string;
  readonly color: string;
  readonly style: object;
}) {
  return (
    <Image
      source={`sf:${symbol}`}
      tintColor={color}
      contentFit="contain"
      style={style}
      accessible={false}
    />
  );
}

/** Whether a tile's picture may load: once the timeline is slow enough, and from then on. */
const useMayLoad = (gate: Gate): boolean => {
  const [may, setMay] = useState(gate.isOpen);

  useEffect(() => (may ? undefined : gate.wait(() => setMay(true))), [may, gate]);

  return may;
};

/** A tile's picture, which fills it: a blur first, or a sign that it can't be shown. */
function TilePicture({
  tile,
  isFirst,
  gate,
}: {
  readonly tile: Tile;
  readonly isFirst: boolean;
  readonly gate: Gate;
}) {
  const { source, attempt, isUnreadable, onError } = usePicture(tile.thumb);
  const mayLoad = useMayLoad(gate);
  const muted = useThemeColor("--color-text-muted");

  // As it was when the tile came: the image view loads its picture anew when this changes.
  const [comesFirst] = useState(isFirst);

  if (tile.state === "failed" || isUnreadable) {
    return (
      <View style={styles.center}>
        <Mark symbol="photo.badge.exclamationmark" color={muted} style={styles.sign} />
      </View>
    );
  }

  if (tile.blur === null && source === null) return null;

  return (
    <Image
      key={attempt}
      source={mayLoad ? source : null}
      placeholder={tile.blur === null ? null : { thumbhash: tile.blur }}
      placeholderContentFit="cover"
      contentFit="cover"
      cachePolicy="memory-disk"
      priority={comesFirst ? "high" : "normal"}
      allowDownscaling={false}
      accessible={false}
      onError={onError}
      style={styles.fill}
    />
  );
}

/** What is written over a tile's picture: that it is a favorite, a Live Photo, or a video's length. */
function Marks({ tile, side }: { readonly tile: Tile; readonly side: number }) {
  const color = useThemeColor("--color-over-photo");
  const hasRoom = side >= ROOM_FOR_MARKS;

  return (
    <>
      {tile.favorite ? (
        <Mark symbol="heart.fill" color={color} style={[styles.mark, styles.start]} />
      ) : null}
      {tile.live && hasRoom ? (
        <Mark symbol="livephoto" color={color} style={[styles.mark, styles.end]} />
      ) : null}
      {tile.durationMs !== null && hasRoom ? (
        <Text
          style={[styles.length, { color }]}
          maxFontSizeMultiplier={side >= 2 * ROOM_FOR_MARKS ? 1.6 : 1.15}
          numberOfLines={1}
        >
          {lengthOf(tile.durationMs)}
        </Text>
      ) : null}
    </>
  );
}

/**
 * One photo in its square. The month under it draws the square itself, which is all there is to see
 * of a photo that the server is still reading.
 */
export const PhotoTile = memo(function PhotoTile({
  tile,
  left,
  top,
  side,
  isFirst,
  gate,
  onOpen,
}: {
  readonly tile: Tile;
  readonly left: number;
  readonly top: number;
  readonly side: number;
  /** Whether the tile is on the screen as it comes, so its picture goes before those around it. */
  readonly isFirst: boolean;
  readonly gate: Gate;
  /** Hears VoiceOver's press; the grid itself hears a finger's. */
  readonly onOpen: (tile: Tile) => void;
}) {
  const isMarked = tile.favorite || tile.live || tile.durationMs !== null;

  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={nameOfTile(tile)}
      onAccessibilityTap={() => onOpen(tile)}
      style={[styles.tile, { left, top, width: side, height: side }]}
    >
      <TilePicture tile={tile} isFirst={isFirst} gate={gate} />
      {isMarked ? <Marks tile={tile} side={side} /> : null}
    </View>
  );
});
