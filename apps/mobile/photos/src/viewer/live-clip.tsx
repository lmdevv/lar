import type { PictureFile } from "@lar-media/photos-core/tile";
import { useEventListener } from "expo";
import { VideoView } from "expo-video";
import { useEffect, useEffectEvent, useState } from "react";
import { StyleSheet } from "react-native";

import { useFilm } from "./use-film";

const styles = StyleSheet.create({ waiting: { opacity: 0 } });

/**
 * The clip of a Live Photo, which plays once in the photo's place. The photo shows until the first
 * picture of the clip does. Key it by the file.
 *
 * @param file - The copy made for playing, or the clip itself until there is one.
 * @param onEnd - Hears that it is over.
 * @param onTrouble - Hears that it can't play.
 */
export function LiveClip({
  file,
  onEnd,
  onTrouble,
}: {
  readonly file: PictureFile;
  readonly onEnd: () => void;
  readonly onTrouble: () => void;
}) {
  const [isDrawn, setIsDrawn] = useState(false);

  const { player, isOver } = useFilm(
    file,
    (made) => {
      // Its sound goes over the person's music, as a Live Photo's does.
      made.audioMixingMode = "mixWithOthers";
    },
    (made) => made.play(),
  );

  useEventListener(player, "playToEnd", onEnd);

  const giveUp = useEffectEvent(() => onTrouble());

  useEffect(() => {
    if (isOver) giveUp();
  }, [isOver]);

  return (
    <VideoView
      player={player}
      nativeControls={false}
      contentFit="cover"
      allowsVideoFrameAnalysis={false}
      pointerEvents="none"
      onFirstFrameRender={() => setIsDrawn(true)}
      style={[StyleSheet.absoluteFill, isDrawn ? null : styles.waiting]}
    />
  );
}
