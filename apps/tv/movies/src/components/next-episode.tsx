import { ViewerAction } from "@lar-media/contracts/diagnostics";
import { useServer } from "@lar-media/mobile-core/connection";
import { artworkUrl } from "@lar-media/movies-core/artwork";
import { nextEpisodeFacts } from "@lar-media/movies-core/player/next-episode";
import { FocusButton } from "@lar-media/tv-ui/controls";
import type { FocusButtonProps } from "@lar-media/tv-ui/controls";
import { TV_MARGIN_X, TvMessage } from "@lar-media/tv-ui/layout";
import { useTvRemote } from "@lar-media/tv-ui/remote";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { Image } from "expo-image";
import { useState } from "react";
import { Modal, StyleSheet, Text, View } from "react-native";

import type { NextEpisodeAction } from "./use-next-episode";
import type { TvController } from "@/lib/tv-controller";

/**
 * AVKit hears Play/Pause only while its own controls have focus, so this button answers it. At the
 * end of the video, Play/Pause presses the button, since playing would start the video over.
 */
export function PlaybackButton({
  controller,
  atEnd = false,
  ...button
}: Omit<FocusButtonProps, "onFocus" | "onBlur"> & {
  readonly controller: TvController;
  /** True when a sleep timer stopped the video a moment before its end. */
  readonly atEnd?: boolean;
}) {
  const [focused, setFocused] = useState(false);

  useTvRemote({
    enabled: focused,
    onPlayPause: () => {
      const { port } = controller;

      const { ended, playing } = port.getState();

      if (atEnd || ended) {
        button.onPress();
      } else if (playing) {
        controller.recordViewerAction(ViewerAction.cases.Pause.make({ by: "viewer" }));
        port.pause();
      } else {
        controller.recordViewerAction(ViewerAction.cases.Play.make({}));
        void port.play();
      }
    },
  });

  return (
    <FocusButton {...button} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} />
  );
}

/** How tall the offer is, with the space above it. */
export const OFFER_HEIGHT = 240;

/**
 * The next episode over the picture, or the question that pauses unattended playback. The offer is a
 * modal because Menu would otherwise pop the player's screen before the app hears of it.
 */
export function NextEpisode({
  action,
  controller,
  bottom,
}: {
  readonly action: NextEpisodeAction;
  readonly controller: TvController;
  /** How far from the bottom of the screen the offer sits, clear of the player's bar. */
  readonly bottom: number;
}) {
  const server = useServer();
  const theme = useTvTheme();

  if (action.kind === "ask") {
    return (
      <View style={styles.question}>
        <TvMessage
          title="Are you still watching?"
          actions={[
            { label: "Keep watching", onPress: action.keepWatching },
            { label: "Done", onPress: action.done },
          ]}
        />
      </View>
    );
  }

  const { episode, seconds } = action;
  const still = artworkUrl(server.mediaUrl, episode.still, "card");

  return (
    <Modal transparent visible animationType="fade" onRequestClose={action.dismiss ?? action.leave}>
      <View style={[styles.offer, { bottom }]}>
        <View style={styles.details}>
          {still === undefined ? null : (
            <Image style={styles.still} source={{ uri: still }} contentFit="cover" />
          )}
          <View style={styles.billing}>
            <Text style={[TYPE.heading, styles.text, { color: theme.text }]} numberOfLines={2}>
              {episode.name}
            </Text>
            <Text style={[TYPE.meta, styles.text, { color: theme.text }]}>
              {nextEpisodeFacts(episode)}
            </Text>
          </View>
        </View>
        <View style={styles.actions}>
          <PlaybackButton
            controller={controller}
            atEnd={action.dismiss === null}
            label={seconds === null ? "Play next" : `Play next in ${String(seconds)}s`}
            rank="primary"
            icon="skip-forward"
            preferredFocus
            onPress={action.play}
          />
          {action.dismiss === null ? null : (
            <PlaybackButton
              controller={controller}
              label="Watch credits"
              rank="quiet"
              onPress={action.dismiss}
            />
          )}
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  question: {
    ...StyleSheet.absoluteFill,
    backgroundColor: "rgba(0,0,0,0.6)",
  },
  offer: {
    position: "absolute",
    right: TV_MARGIN_X,
    gap: 24,
    alignItems: "flex-end",
  },
  details: {
    flexDirection: "row",
    alignItems: "center",
    gap: 24,
    maxWidth: 660,
  },
  still: {
    width: 208,
    height: 117,
    borderRadius: 10,
  },
  billing: {
    flexShrink: 1,
    gap: 6,
  },
  text: {
    textShadowColor: "#000000",
    textShadowRadius: 8,
    textShadowOffset: { width: 0, height: 2 },
  },
  actions: {
    flexDirection: "row",
    gap: 18,
  },
});
