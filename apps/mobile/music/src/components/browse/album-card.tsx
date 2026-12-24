import { Pressable, View } from "react-native";

import { Artwork } from "@/components/ui/artwork";
import { Text } from "@/components/ui/text";
import { creditText } from "@lar-media/music-core/credits";
import type { CardAlbum } from "@/lib/offline-library";

import { moreAction, openAlbumActions, usePageRow } from "./rows";

const SIZES = {
  rail: { card: "w-ios-168", art: "size-ios-168" },
  artist: { card: "w-ios-160", art: "size-ios-160" },
  fill: { card: "w-full", art: "aspect-square w-full" },
} as const;

/** How wide a card is. */
type AlbumCardSize = keyof typeof SIZES;

/** One album as a card. */
export function AlbumCard({
  album,
  size = "rail",
  beforeOpen,
}: {
  readonly album: CardAlbum;
  readonly size?: AlbumCardSize;
  /** Runs before the album opens, from a tap or its preview. */
  readonly beforeOpen?: () => void;
}) {
  const { card, art } = SIZES[size];
  const year = album.year === null ? "" : String(album.year);
  const artists = creditText(album);
  const row = usePageRow("album", album, { kind: "album", album }, beforeOpen);
  const more = moreAction(() => openAlbumActions(album));

  // The card is the button, so VoiceOver reaches it; the menu's trigger is a view inside it that
  // holds the card's gap, since the preview and menu render beside it.
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${album.title}, ${artists}`}
      accessibilityHint={row.accessibilityHint}
      accessibilityActions={[{ name: more.name, label: more.label }]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === more.name) more.run();
      }}
      {...row.press}
      className={`${card} active:opacity-70`}
    >
      {row.menuAround(
        <View className="w-full gap-2">
          <Artwork url={album.artUrl} recyclingKey={album.id} className={`${art} rounded-lg`} />
          <View>
            <Text variant="bodyStrong" numberOfLines={1}>
              {album.title}
            </Text>
            <Text variant="secondary" tone="muted" numberOfLines={1}>
              {size === "artist" ? year : artists}
            </Text>
          </View>
        </View>,
      )}
    </Pressable>
  );
}
