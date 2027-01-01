import { clockTime, fullDay } from "@lar-media/photos-core/dates";
import type { Tile } from "@lar-media/photos-core/tile";
import { Image } from "expo-image";
import { ChevronLeft, Download, Info, Share } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import type { ReactNode } from "react";
import { Dimensions, Pressable, StyleSheet, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Icon } from "@/components/ui/icon";
import { Text } from "@/components/ui/text";

import type { BarRoom } from "./flight";
import { besideButtons } from "./window-buttons";

/** A bar's height without what the phone itself covers. */
const BAR = 52;

/** How far past a bar its shade goes. */
const FADE = 28;

/** The largest the bars' words get, so they stay one bar. VoiceOver and Details have them too. */
const LARGEST = 1.4;

/** How much of the screen the bars take. */
export const useBarRoom = (): BarRoom => {
  const { top, bottom } = useSafeAreaInsets();

  return { top: top + BAR, bottom: bottom + BAR };
};

const styles = StyleSheet.create({
  top: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    paddingBottom: FADE,
    backgroundImage: "linear-gradient(to bottom, #000000b3, #00000000)",
  },
  bottom: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    paddingTop: FADE,
    backgroundImage: "linear-gradient(to top, #000000b3, #00000000)",
  },
  symbol: { width: 26, height: 26 },
});

/** A button of a bar: a glyph with room for a finger. */
function BarButton({
  label,
  name,
  onPress,
  disabled = false,
  children,
}: {
  readonly label: string;
  /** What native code finds the button by. */
  readonly name?: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <Pressable
      testID={name}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      hitSlop={4}
      className={`h-11 w-11 items-center justify-center active:opacity-60 ${
        disabled ? "opacity-disabled" : ""
      }`}
    >
      {children}
    </Pressable>
  );
}

function GlyphButton({
  icon,
  ...button
}: {
  readonly icon: LucideIcon;
  readonly label: string;
  readonly name?: string;
  readonly onPress: () => void;
  readonly disabled?: boolean;
}) {
  return (
    <BarButton {...button}>
      <Icon icon={icon} />
    </BarButton>
  );
}

/** The way back, and when the open photo was taken. */
export function TopBar({
  tile,
  status,
  onClose,
}: {
  readonly tile: Tile;
  /** Where the photo is now, if not in the list it is open in. */
  readonly status: string | null;
  readonly onClose: () => void;
}) {
  const { top, left, right } = useSafeAreaInsets();
  const beside = besideButtons(useWindowDimensions(), Dimensions.get("screen"));

  return (
    <View
      pointerEvents="box-none"
      style={[styles.top, { paddingTop: top, paddingLeft: left + beside, paddingRight: right }]}
    >
      <View className="flex-row items-center px-2" style={{ height: BAR }}>
        <GlyphButton icon={ChevronLeft} label="Back" onPress={onClose} />
        <View pointerEvents="none" className="min-w-0 flex-1 items-center">
          <Text variant="bodyStrong" maxFontSizeMultiplier={LARGEST} numberOfLines={1}>
            {fullDay(tile.takenAt)}
          </Text>
          <Text variant="label" maxFontSizeMultiplier={LARGEST} numberOfLines={1}>
            {[clockTime(tile.takenAt), status].filter((part) => part !== null).join(" · ")}
          </Text>
        </View>
        <View className="w-11" />
      </View>
    </View>
  );
}

/** What a person does with the open photo. */
export function BottomBar({
  canSend,
  canInform,
  onShare,
  onInform,
  onSave,
}: {
  /** Whether there is a file to save or share, and nothing else is on its way out. */
  readonly canSend: boolean;
  readonly canInform: boolean;
  readonly onShare: () => void;
  readonly onInform: () => void;
  readonly onSave: () => void;
}) {
  const { bottom, left, right } = useSafeAreaInsets();

  return (
    <View
      pointerEvents="box-none"
      style={[styles.bottom, { paddingBottom: bottom, paddingLeft: left, paddingRight: right }]}
    >
      <View
        className="w-full max-w-readable flex-row items-center justify-between self-center px-4"
        style={{ height: BAR }}
      >
        <GlyphButton
          icon={Share}
          label="Share"
          // The share sheet of an iPad comes from it (`PhotoExportModule.swift`).
          name="share-photo"
          disabled={!canSend}
          onPress={onShare}
        />
        <GlyphButton icon={Info} label="Details" disabled={!canInform} onPress={onInform} />
        <GlyphButton icon={Download} label="Save to Photos" disabled={!canSend} onPress={onSave} />
      </View>
    </View>
  );
}

/** The mark of a Live Photo, which plays its clip and stops it. */
export function LiveButton({
  isPlaying,
  onPress,
}: {
  readonly isPlaying: boolean;
  readonly onPress: () => void;
}) {
  const { left } = useSafeAreaInsets();
  const { top } = useBarRoom();

  return (
    <View className="absolute" style={{ top, left: left + 8 }}>
      <BarButton label={isPlaying ? "Stop" : "Play Live Photo"} onPress={onPress}>
        <Image
          source={isPlaying ? "sf:livephoto.play" : "sf:livephoto"}
          tintColor="#ffffff"
          contentFit="contain"
          accessible={false}
          style={styles.symbol}
        />
      </BarButton>
    </View>
  );
}
