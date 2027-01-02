import {
  stationArtFit,
  useBroadcast,
  useRadioLibrary,
  useStationArtwork,
} from "@lar-media/player/radio";
import { LinearGradient } from "expo-linear-gradient";
import { router } from "expo-router";
import {
  ChevronDown,
  Ellipsis,
  Heart,
  ListMusic,
  Pause,
  Play,
  Plus,
  Radio,
  RotateCw,
} from "lucide-react-native";
import { useState } from "react";
import {
  ActionSheetIOS,
  Alert,
  Image,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { copyText } from "@/components/settings/clipboard";
import { Artwork } from "@/components/ui/artwork";
import { Icon } from "@/components/ui/icon";
import { IconButton } from "@/components/ui/icon-button";
import { Text } from "@/components/ui/text";
import { stationColors } from "@/lib/art-tint";
import { useMusic, useQueryState } from "@/lib/platform";
import { clock } from "@lar-media/music-core/playback-format";
import { useThemeColor } from "@/lib/theme-color";
import { useRadioReturn } from "@/player";
import { AirPlayButton } from "@/player/audio-route";

import { NOW_PLAYING_PRESENTATION } from "./now-playing-presentation";
import { SleepTimerButton } from "./sleep-timer";

type Broadcast = NonNullable<ReturnType<typeof useBroadcast>>;

const artSizes = {
  row: { frame: "size-hit-target rounded-md", icon: 24 },
  mini: { frame: "size-8 shrink-0 rounded-sm", icon: 20 },
  grid: { frame: "aspect-square w-full rounded-lg", icon: 64 },
  large: { frame: "aspect-square w-full rounded-mobile-card", icon: 116 },
};

const stationArtImageStyle = StyleSheet.create({
  emblem: {
    width: "42%",
    height: "42%",
    maxWidth: 96,
    maxHeight: 96,
    borderRadius: 8,
  },
  contain: {
    position: "absolute",
    top: 12,
    right: 12,
    bottom: 12,
    left: 12,
  },
});

const stationArtImageStyles = {
  emblem: stationArtImageStyle.emblem,
  contain: stationArtImageStyle.contain,
  cover: StyleSheet.absoluteFill,
} as const;

/** Station artwork is an embedded image. A radio glyph stands in for missing covers. */
export function StationArt({
  url: artwork = null,
  stationuuid = null,
  name,
  size = "row",
}: {
  readonly url?: string | null;
  readonly stationuuid?: string | null;
  readonly name: string;
  readonly size?: keyof typeof artSizes;
}) {
  const white = useThemeColor("--color-dark-text");
  const [failed, setFailed] = useState<string | null>(null);

  const [natural, setNatural] = useState<{
    readonly url: string;
    readonly width: number;
    readonly height: number;
  } | null>(null);

  const url = useStationArtwork(stationuuid, artwork);
  const { frame, icon } = artSizes[size];
  const fallback = url === null || url === failed;
  const large = size === "grid" || size === "large";

  const fit =
    natural !== null && natural.url === url
      ? stationArtFit(large, natural.width, natural.height)
      : "cover";

  if (size === "mini" && fallback) return <Icon icon={Radio} tone="accent" size="inline" />;

  const imageStyle = stationArtImageStyles[fit];

  return (
    <View
      accessibilityElementsHidden
      className={frame + " items-center justify-center overflow-hidden"}
    >
      <LinearGradient colors={stationColors(name)} style={StyleSheet.absoluteFill} />
      {fallback ? (
        <Radio size={icon} color={white} strokeWidth={1.5} />
      ) : (
        <Image
          source={{ uri: url }}
          resizeMode={fit === "cover" ? "cover" : "contain"}
          style={imageStyle}
          onLoad={(event) => {
            const { width, height } = event.nativeEvent.source;
            setNatural({ url, width, height });
          }}
          onError={() => setFailed(url)}
        />
      )}
    </View>
  );
}

function ReturnToQueue({ leave }: { readonly leave: () => void }) {
  const song = useRadioReturn();
  const detail = song === null ? null : song.title + " · Paused at " + clock(song.positionMs);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel="Return to queue"
      accessibilityValue={detail === null ? undefined : { text: detail }}
      onPress={() => {
        leave();
        router.back();
      }}
      className="min-h-row-touch flex-row items-center gap-3 border-t border-dark-text/15 pt-4 active:opacity-60"
    >
      {song === null ? null : <Artwork url={song.artUrl} className="size-12 rounded-md" />}
      <View className="min-w-0 flex-1">
        <Text variant="bodyStrong" tone="overArt">
          Return to queue
        </Text>
        {detail === null ? null : (
          <Text tone="overArt" variant="secondary" numberOfLines={2} className="opacity-85">
            {detail}
          </Text>
        )}
      </View>
      <Icon icon={ListMusic} tone="overArt" />
    </Pressable>
  );
}

const showDetails = ({ station, title }: Broadcast) => {
  const entries = [
    { label: "Copy station name", value: station.name },
    ...(title === null ? [] : [{ label: "Copy live title", value: title }]),
  ];

  ActionSheetIOS.showActionSheetWithOptions(
    {
      title: station.name,
      message: title ?? undefined,
      options: [...entries.map((entry) => entry.label), "Cancel"],
      cancelButtonIndex: entries.length,
    },
    (index) => {
      const selected = entries[index];

      if (selected !== undefined)
        void copyText(selected.value).catch(() => Alert.alert("Couldn’t copy text"));
    },
  );
};

const close = () => router.back();

const pause = { action: "Pause", glyph: Pause };

const controls = {
  loading: { ...pause, state: "Connecting…" },
  buffering: { ...pause, state: "Connecting…" },
  playing: { ...pause, state: "Live" },
  paused: { action: "Play", glyph: Play, state: "Paused" },
  error: { action: "Retry", glyph: RotateCw, state: "Offline" },
};

function LiveScreen({ live }: { readonly live: Broadcast }) {
  const { station, stationId, title, status, toggle, error, leave } = live;
  const { busy, canManage, savePreview, favorite, error: actionError } = useRadioLibrary();
  const query = useQueryState(useMusic().radio.get, station.preview ? "skip" : { stationId });
  const saved = query.status === "success" ? query.data : null;
  const insets = useSafeAreaInsets();
  const dark = useThemeColor("--color-dark-bg");
  const { action, glyph: ToggleIcon, state } = controls[status];
  const liked = saved?.favorite === true;
  const label = station.preview ? "Save " : liked ? "Unfavorite " : "Favorite ";

  return (
    <View
      className="flex-1 bg-dark-bg"
      accessibilityViewIsModal
      onAccessibilityEscape={close}
      style={{
        paddingTop: NOW_PLAYING_PRESENTATION === "window" ? insets.top : 0,
        paddingBottom: insets.bottom,
        paddingLeft: insets.left,
        paddingRight: insets.right,
      }}
    >
      <View pointerEvents="none" accessibilityElementsHidden style={StyleSheet.absoluteFill}>
        <LinearGradient colors={stationColors(station.name)} style={StyleSheet.absoluteFill} />
        {station.artUrl === null ? null : (
          <Image source={{ uri: station.artUrl }} blurRadius={75} style={StyleSheet.absoluteFill} />
        )}
        <LinearGradient
          colors={["#080c1b99", "#10152866", "#101322eb", "#0d1020"]}
          locations={[0, 0.3, 0.69, 1]}
          style={StyleSheet.absoluteFill}
        />
      </View>
      <View className="w-full max-w-ios-480 flex-row items-center justify-between self-center px-4 py-2">
        <IconButton icon={ChevronDown} tone="overArt" label="Close player" onPress={close} />
        <Text variant="label" tone="overArt" accessibilityRole="header">
          {station.preview ? "Station preview" : "Radio"}
        </Text>
        <IconButton
          icon={Ellipsis}
          tone="overArt"
          label="Station details"
          onPress={() => showDetails(live)}
        />
      </View>
      <ScrollView
        contentInsetAdjustmentBehavior="never"
        contentContainerClassName="grow justify-center"
        showsVerticalScrollIndicator={false}
      >
        <View className="w-full max-w-ios-480 gap-ios-28 self-center px-ios-28 pt-3 pb-6">
          <View className="px-2">
            <StationArt url={station.artUrl} name={station.name} size="large" />
          </View>
          <View className="flex-row items-center gap-3">
            <View accessibilityLiveRegion="polite" className="min-w-0 flex-1 gap-1">
              <Text variant="title" numberOfLines={2} tone="overArt">
                {title ?? station.name}
              </Text>
              <View className="flex-row items-center gap-2">
                <View className="size-2 rounded-full bg-dark-danger" />
                <Text variant="label" tone="overArt" style={{ color: "#ffc1cd" }}>
                  {state}
                </Text>
                {title === null ? null : (
                  <Text
                    variant="callout"
                    tone="overArt"
                    className="shrink opacity-85"
                    numberOfLines={1}
                  >
                    · {station.name}
                  </Text>
                )}
              </View>
            </View>
            {(station.preview ? canManage : saved !== null) ? (
              <Pressable
                accessibilityLabel={label + station.name}
                accessibilityRole="button"
                disabled={busy}
                onPress={() => (saved === null ? void savePreview() : void favorite(saved))}
                className="min-h-hit-target flex-row items-center gap-1 rounded-full bg-dark-text/10 px-3 active:opacity-60 disabled:opacity-60"
              >
                <Icon
                  icon={station.preview ? Plus : Heart}
                  size="field"
                  tone="overArt"
                  filled={liked}
                />
                <Text variant="label" tone="overArt">
                  {station.preview ? "Save" : liked ? "Favorite" : "Saved"}
                </Text>
              </Pressable>
            ) : null}
          </View>
          {(error ?? actionError) === null ? null : (
            <Text tone="overArt" accessibilityRole="alert">
              {error ?? actionError}
            </Text>
          )}
          <View className="flex-row items-center justify-evenly">
            <SleepTimerButton live />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={action}
              onPress={() => void toggle()}
              className="size-ios-72 items-center justify-center rounded-full bg-dark-text active:opacity-80"
            >
              <ToggleIcon size={30} color={dark} fill={status === "error" ? "none" : dark} />
            </Pressable>
            <AirPlayButton overArt />
          </View>
          <ReturnToQueue leave={leave} />
        </View>
      </ScrollView>
    </View>
  );
}

/** The same live transport in the tab accessory, iPad player bar and Now Playing. */
export function LiveRadio({ full = false }: { readonly full?: boolean }) {
  const live = useBroadcast();

  if (live === null) return null;
  const { station, title, toggle, status, leave } = live;

  if (full) return <LiveScreen live={live} />;

  const { state, action, glyph } = controls[status];
  const label = title ?? station.name;

  const detail = [state, station.preview ? "Preview" : null, title !== null ? station.name : null]
    .filter(Boolean)
    .join(" · ");

  return (
    <View className="flex-1 flex-row items-center gap-1 px-2">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label + ", " + detail}
        onPress={() => router.push("/player")}
        className="min-w-0 flex-1 flex-row items-center gap-2"
      >
        <StationArt url={station.artUrl} name={station.name} size="mini" />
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
