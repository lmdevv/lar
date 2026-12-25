import { resolveArtistAvatar } from "@lar-media/contracts/artist-artwork";
import type { ArtistAvatarInput } from "@lar-media/contracts/artist-artwork";
import { useLoadableArtist } from "@lar-media/sdk/react";
import { LinearGradient } from "expo-linear-gradient";
import { StyleSheet, View } from "react-native";

import { placeholderColors } from "@/lib/art";

import { Artwork } from "./artwork";
import { Text } from "./text";

const FACE_SAFE_POSITION = { top: "20%" } as const;

const SIZE_STYLES = {
  sm: { frame: "size-12", text: "subheading" },
  md: { frame: "size-16", text: "panelHeading" },
  lg: { frame: "size-ios-128", text: "display" },
  xl: { frame: "size-ios-192", text: "figure" },
} as const;

export interface ArtistAvatarProps {
  readonly artist: ArtistAvatarInput;
  /** Preset diameter and monogram scale. */
  readonly size: keyof typeof SIZE_STYLES;
  /** Optional extra layout or ring classes, such as `shrink-0` or a border. */
  readonly className?: string;
}

/**
 * A circular artist avatar: the portrait with face-safe framing, else centered album art, else a
 * deterministic gradient monogram. An image that fails to load gives way to the next.
 */
export function ArtistAvatar({ artist, size, className = "" }: ArtistAvatarProps) {
  const [loadable, markFailed] = useLoadableArtist(artist);
  const avatar = resolveArtistAvatar(loadable);
  const { frame, text } = SIZE_STYLES[size];

  if (avatar.kind !== "monogram") {
    return (
      <Artwork
        url={avatar.url}
        className={`rounded-full ${frame} ${className}`}
        recyclingKey={`${artist.id}:${avatar.kind}`}
        contentPosition={avatar.kind === "portrait" ? FACE_SAFE_POSITION : "center"}
        onFailed={markFailed}
      />
    );
  }

  return (
    <View
      className={`overflow-hidden rounded-full ${frame} ${className}`}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      <LinearGradient
        colors={placeholderColors(artist.id)}
        start={{ x: 0, y: 0 }}
        end={{ x: 1, y: 1 }}
        style={StyleSheet.absoluteFill}
      />
      <View className="size-full items-center justify-center bg-dark-canvas/40 px-1">
        <Text
          variant={text}
          tone="overArt"
          numberOfLines={1}
          maxFontSizeMultiplier={1.2}
          className="text-center"
        >
          {avatar.initials}
        </Text>
      </View>
    </View>
  );
}
