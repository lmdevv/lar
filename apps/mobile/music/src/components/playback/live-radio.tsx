import { useBroadcast } from "@lar-media/player/radio";
import { router } from "expo-router";
import { ListMusic, Pause, Play, Radio, RotateCw } from "lucide-react-native";
import { Image, Pressable, View } from "react-native";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { IconButton } from "@/components/ui/icon-button";
import { Page } from "@/components/ui/page";
import { Text } from "@/components/ui/text";
import { AirPlayButton } from "@/player/audio-route";
import { SleepTimerButton } from "./sleep-timer";

/** Station artwork is an embedded image. A radio glyph stands in for missing covers. */
export function StationArt({
  url,
  large = false,
}: {
  readonly url: string | null;
  readonly large?: boolean;
}) {
  const size = large ? "aspect-square w-2/3 max-w-72 rounded-3xl" : "size-11 rounded-lg";

  return url === null ? (
    <View className={size + " items-center justify-center bg-accent/10"}>
      <Icon icon={Radio} tone="accent" size={large ? "state" : "nav"} />
    </View>
  ) : (
    <Image source={{ uri: url }} className={size} />
  );
}

/** The same live transport in the tab accessory, iPad player bar and Now Playing. */
export function LiveRadio({ full = false }: { readonly full?: boolean }) {
  const live = useBroadcast();

  if (live === null) return null;
  const { station, title, error, toggle, status, leave } = live;
  const failed = status === "error";
  const paused = status === "paused";

  const state = failed
    ? "Offline"
    : paused
      ? "Paused"
      : status === "playing"
        ? "Live"
        : "Connecting…";

  const action = failed ? "Retry" : paused ? "Play" : "Pause";
  const glyph = failed ? RotateCw : paused ? Play : Pause;
  const label = title ?? station.name;

  const detail = [state, station.preview ? "Preview" : null, title !== null ? station.name : null]
    .filter(Boolean)
    .join(" · ");

  if (full)
    return (
      <Page title="Radio" bottom="plain">
        <View className="items-center gap-5 py-6">
          <StationArt url={station.artUrl} large />
          <Text variant="title" className="text-center">
            {label}
          </Text>
          <Text variant="bodyStrong" tone="accent">
            {detail}
          </Text>
          {error !== null ? (
            <Text tone="danger" accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          <View className="flex-row items-center gap-5">
            <SleepTimerButton live />
            <Button label={action} icon={glyph} onPress={() => void toggle()} />
            <AirPlayButton />
          </View>
          <Button
            label="Return to queue"
            variant="secondary"
            icon={ListMusic}
            onPress={() => {
              leave();
              router.back();
            }}
          />
        </View>
      </Page>
    );

  return (
    <View className="flex-1 flex-row items-center gap-1 px-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label + ", " + detail}
        onPress={() => router.push("/player")}
        className="min-w-0 flex-1 flex-row items-center gap-2"
      >
        <Icon icon={Radio} tone="accent" size="inline" />
        <View className="min-w-0 flex-1">
          <Text variant="label" numberOfLines={1}>
            {label}
          </Text>
          <Text variant="caption" tone="muted" numberOfLines={1}>
            {detail}
          </Text>
        </View>
      </Pressable>
      <IconButton icon={glyph} label={action} onPress={() => void toggle()} />
      <IconButton icon={ListMusic} label="Return to queue" onPress={leave} />
    </View>
  );
}
