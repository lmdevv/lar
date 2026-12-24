import { router } from "expo-router";
import { NativeTabs } from "expo-router/native-tabs";
import { FastForward, Pause, Play } from "lucide-react-native";
import { Pressable, View } from "react-native";

import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import { Artwork } from "@/components/ui/artwork";
import { creditText } from "@lar-media/music-core/credits";
import { playsOn, progressOf } from "@lar-media/music-core/playback-format";
import { useNowPlaying, usePlaybackPosition, usePlayerActions } from "@/player";
import type { NowPlaying } from "@/player";

function Progress() {
  const { positionMs, durationMs } = usePlaybackPosition();

  return (
    <View className="mt-1 h-0.5 overflow-hidden rounded-full bg-border">
      <View
        className="h-full rounded-full bg-text-muted"
        style={{ width: `${progressOf(positionMs, durationMs) * 100}%` }}
      />
    </View>
  );
}

const openNowPlaying = () => {
  router.push("/player");
};

/** What the mini player shows of a song. */
interface Shown {
  readonly title: string;
  /** The song's artists as one line: the player opens Now Playing, so they aren't links. */
  readonly artist: string;
  readonly artUrl: string | null;
}

/** A Jam's song this person may not play, as a kid an explicit one, while it plays. */
export const HIDDEN_SONG: Shown = {
  title: "Hidden song",
  artist: "Not available to you",
  artUrl: null,
};

/** What the mini player shows of the playing song, of a Jam's hidden one, or null for none. */
const shownOf = (song: NowPlaying | null, hidden: boolean): Shown | null => {
  if (song !== null) return { title: song.title, artist: creditText(song), artUrl: song.artUrl };

  return hidden ? HIDDEN_SONG : null;
};

/** The mini player for the accessory's current placement. */
export function MiniPlayer() {
  const placement = NativeTabs.BottomAccessory.usePlacement();
  const { nowPlaying: song, status, hidden } = useNowPlaying();
  const actions = usePlayerActions();
  const nowPlaying = shownOf(song, hidden);

  if (nowPlaying === null) return null;
  const playing = playsOn(status);

  const toggle = (
    <IconButton
      icon={playing ? Pause : Play}
      label={playing ? "Pause" : "Play"}
      size={placement === "inline" ? "inline" : "nav"}
      filled
      onPress={() => void actions.toggle()}
    />
  );

  if (placement === "inline") {
    return (
      <View className="flex-1 flex-row items-center gap-2 pl-2">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Now playing: ${nowPlaying.title}, ${nowPlaying.artist}`}
          accessibilityHint="Opens Now Playing"
          onPress={openNowPlaying}
          className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-60"
        >
          <Artwork url={nowPlaying.artUrl} className="size-8 shrink-0 rounded-sm" />
          <View className="min-w-0 flex-1">
            <Text variant="caption" tone="muted" numberOfLines={1}>
              {nowPlaying.artist}
            </Text>
            <Text variant="label" numberOfLines={1}>
              {nowPlaying.title}
            </Text>
          </View>
        </Pressable>
        {toggle}
      </View>
    );
  }

  return (
    <View className="flex-1 flex-row items-center gap-2 px-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Now playing: ${nowPlaying.title}, ${nowPlaying.artist}`}
        accessibilityHint="Opens Now Playing"
        onPress={openNowPlaying}
        className="min-w-0 flex-1 flex-row items-center gap-2 active:opacity-60"
      >
        <Artwork url={nowPlaying.artUrl} className="size-row shrink-0 rounded-md" />
        <View className="min-w-0 flex-1">
          <Text variant="label" numberOfLines={1}>
            {nowPlaying.title}
          </Text>
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {nowPlaying.artist}
          </Text>
          <Progress />
        </View>
      </Pressable>
      {toggle}
      <IconButton icon={FastForward} label="Next" filled onPress={() => void actions.next()} />
    </View>
  );
}
