import type { Tile } from "@lar-media/photos-core/tile";
import { StyleSheet } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import type { SharedValue } from "react-native-reanimated";

import { usePicture } from "@/library/pictures";

import { between, cropInto } from "./flight";
import type { Rect } from "./flight";
import { PhotoLayers } from "./photo-layers";

const styles = StyleSheet.create({ clip: { position: "absolute", overflow: "hidden" } });

/**
 * The photo on its way between its square in the grid and its place on the screen. It is there
 * before it leaves too, unseen, so its pictures are drawn by then.
 *
 * @param laid - The box it is laid out in, which stays the same on the way.
 * @param whole - Where it is when `progress` is 1.
 * @param square - Where it is when `progress` is 0; null to stay.
 * @param landed - Whether the pages show the photo instead, as 1.
 */
export function FlightView({
  tile,
  laid,
  whole,
  square,
  progress,
  landed,
}: {
  readonly tile: Tile;
  readonly laid: Rect;
  readonly whole: Rect;
  readonly square: Rect | null;
  readonly progress: SharedValue<number>;
  readonly landed: SharedValue<number>;
}) {
  const large = usePicture(tile.preview);

  const clip = useAnimatedStyle(() => {
    const { x, y, scaleX, scaleY } = cropInto(
      between(square ?? whole, whole, progress.get()),
      laid,
    );

    return {
      opacity: landed.get() === 1 ? 0 : 1,
      transform: [{ translateX: x }, { translateY: y }, { scaleX }, { scaleY }],
    };
  });

  const inner = useAnimatedStyle(() => {
    const { innerX, innerY } = cropInto(between(square ?? whole, whole, progress.get()), laid);

    return { transform: [{ scaleX: innerX }, { scaleY: innerY }] };
  });

  return (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      style={[
        styles.clip,
        { left: laid.x, top: laid.y, width: laid.width, height: laid.height },
        clip,
      ]}
    >
      <Animated.View style={[StyleSheet.absoluteFill, inner]}>
        <PhotoLayers tile={tile} large={large} isFirst />
      </Animated.View>
    </Animated.View>
  );
}
