import type { PictureFile, Tile } from "@lar-media/photos-core/tile";
import { Image } from "expo-image";
import { useEffect, useEffectEvent } from "react";
import { PixelRatio, StyleSheet, View } from "react-native";

import { useFile } from "@/library/pictures";

import { drawnSize } from "./flight";
import type { Rect } from "./flight";
import type { OnTrouble } from "./trouble";

/** The longer side of the large picture, past which only the photo's own file has more to show. */
const LARGE_SIDE = 1440;

/** Whether the photo's own file has more pixels than its large picture. */
export const hasMore = ({ width, height }: Tile): boolean => Math.max(width, height) > LARGE_SIDE;

const styles = StyleSheet.create({
  drawn: { position: "absolute", left: 0, top: 0, transformOrigin: "left top" },
});

/**
 * The photo's own pixels, for a person who zooms in. iOS reads the file at the size it is drawn at,
 * so a very large one never takes more memory than `drawnSize` says, and nothing of it is kept once
 * the photo is left. One that iOS can't read leaves the large picture as it is.
 */
export function CloseUp({
  file,
  tile,
  place,
  onTrouble,
}: {
  readonly file: PictureFile;
  readonly tile: Tile;
  readonly place: Rect;
  readonly onTrouble: OnTrouble;
}) {
  const { address, attempt, isOver, isUnreadable, onError, retry } = useFile(file);
  const { width, height } = drawnSize(tile);
  const density = PixelRatio.get();
  const isLost = isOver && !isUnreadable;

  const tell = useEffectEvent(() =>
    onTrouble("full", isLost ? { text: "The full size didn’t load", retry } : null),
  );

  useEffect(() => {
    tell();
  }, [isLost]);

  useEffect(() => () => onTrouble("full", null), [onTrouble]);

  if (address === null || isOver) return null;

  // expo-image draws to the size of its own frame, so what fits it to the photo is around it.
  return (
    <View
      style={[
        styles.drawn,
        {
          width: width / density,
          height: height / density,
          transform: [
            { scaleX: (place.width * density) / width },
            { scaleY: (place.height * density) / height },
          ],
        },
      ]}
    >
      <Image
        key={attempt}
        source={{ uri: address }}
        cachePolicy="none"
        contentFit="fill"
        enforceEarlyResizing
        priority="high"
        accessible={false}
        onError={onError}
        style={StyleSheet.absoluteFill}
      />
    </View>
  );
}
