import type { PictureFile } from "@lar-media/photos-core/tile";
import { useEventListener } from "expo";
import { VideoView } from "expo-video";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState } from "react";
import type { Ref } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";

import { START, heardAt, heardPlaying, isAtEnd, sentTo } from "./spot";
import type { Spot } from "./spot";
import type { OnTrouble } from "./trouble";
import { useFilm } from "./use-film";

/** How often the film says where it is, in seconds. */
const TELL_EVERY = 0.5;

const styles = StyleSheet.create({
  center: { alignItems: "center", justifyContent: "center" },
  waiting: { opacity: 0 },
});

/** What a keyboard does to the film. */
export interface FilmHandle {
  /** Plays it, or pauses it. */
  readonly toggle: () => void;
}

/**
 * A video that plays in its place, with iOS's own controls. When another file takes the place of
 * this one it goes on from the same moment, playing or paused as it was. Key it by the photo.
 *
 * @param file - The copy made for playing, or the video itself until there is one.
 * @param onTrouble - Hears why it can't play, and that it can again as null.
 */
export function Film({
  file,
  onTrouble,
  ref,
}: {
  readonly file: PictureFile;
  readonly onTrouble: OnTrouble;
  readonly ref: Ref<FilmHandle>;
}) {
  const [isDrawn, setIsDrawn] = useState(false);
  const spot = useRef<Spot>(START);
  const isCopy = file.rendition === "play";

  const { player, isBegun, isOver, isUnreadable, retry } = useFilm(
    file,
    (made) => {
      made.timeUpdateEventInterval = TELL_EVERY;
    },
    (made) => {
      const { position, isWanted } = spot.current;

      spot.current = sentTo(spot.current);
      made.currentTime = position;

      if (isWanted) made.play();
    },
  );

  useEventListener(player, "timeUpdate", ({ currentTime }) => {
    // Also before it is ready: a paused film says only then that it is where it was sent.
    if (isBegun()) spot.current = heardAt(spot.current, currentTime);
  });

  useEventListener(player, "playingChange", ({ isPlaying }) => {
    if (isBegun() && player.status === "readyToPlay") {
      spot.current = heardPlaying(spot.current, isPlaying);
    }
  });

  const tell = useEffectEvent(() => {
    if (!isOver) onTrouble("film", null);
    else if (!isUnreadable) onTrouble("film", { text: "This video didn’t load", retry });
    else if (isCopy) onTrouble("film", { text: "This video can’t play here", retry: null });
    else onTrouble("film", { text: "This video isn’t ready to play yet", retry });
  });

  useEffect(() => {
    tell();
  }, [isOver, isUnreadable, isCopy]);

  useEffect(() => () => onTrouble("film", null), [onTrouble]);

  useImperativeHandle(ref, () => ({
    toggle: () => {
      if (player.playing) player.pause();
      else if (isAtEnd(player.currentTime, player.duration)) player.replay();
      else player.play();
    },
  }));

  const isSeen = isDrawn && !isOver;

  // Its view stays once it can't play: a finger may be on it, and iOS would end its swipe.
  return (
    <>
      <VideoView
        player={player}
        nativeControls
        contentFit="contain"
        allowsVideoFrameAnalysis={false}
        onFirstFrameRender={() => setIsDrawn(true)}
        style={[StyleSheet.absoluteFill, isSeen ? null : styles.waiting]}
      />
      {isDrawn || isOver ? null : (
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, styles.center]}>
          <ActivityIndicator size="large" color="#ffffff" accessibilityLabel="Loading" />
        </View>
      )}
    </>
  );
}
