import type { Tile } from "@lar-media/photos-core/tile";
import { Image } from "expo-image";
import { useState } from "react";
import { StyleSheet } from "react-native";

import { usePicture } from "@/library/pictures";
import type { LoadedPicture } from "@/library/pictures";

/** One of a photo's pictures, which fills the photo's box. */
function Layer({
  picture,
  blur,
  isFirst,
}: {
  readonly picture: LoadedPicture;
  readonly blur: string | null;
  readonly isFirst: boolean;
}) {
  const { source, attempt, onError } = picture;
  // As it was when the picture came: the image view loads it anew when this changes.
  const [comesFirst] = useState(isFirst);

  return (
    <Image
      key={attempt}
      source={source}
      placeholder={blur === null ? null : { thumbhash: blur }}
      placeholderContentFit="fill"
      contentFit="cover"
      cachePolicy="memory-disk"
      priority={comesFirst ? "high" : "normal"}
      allowDownscaling={false}
      accessible={false}
      onError={onError}
      style={StyleSheet.absoluteFill}
    />
  );
}

/**
 * A photo as far as it has come: its blur, the grid's picture, which is there at once, and the large
 * one over it.
 *
 * @param large - The large picture as it loads; null while it is not this photo's turn.
 */
export function PhotoLayers({
  tile,
  large,
  isFirst,
}: {
  readonly tile: Tile;
  readonly large: LoadedPicture | null;
  readonly isFirst: boolean;
}) {
  const small = usePicture(tile.thumb);

  return (
    <>
      <Layer picture={small} blur={tile.blur} isFirst={isFirst} />
      {large === null ? null : <Layer picture={large} blur={null} isFirst={isFirst} />}
    </>
  );
}
