import type { ArtistCard } from "@lar-media/music-core/models";
import { FlatList, Pressable, View } from "react-native";

import { Artwork } from "@/components/ui/artwork";
import { SectionHeader } from "@/components/ui/section-header";
import { Text } from "@/components/ui/text";

import { useArtistVoiceOver, usePageRow } from "./rows";

/**
 * One artist as a round tile: their art in a circle, their name under it. A tap opens the artist;
 * touching and holding shows the artist's menu over a compact preview card.
 */
function ArtistTile({ artist }: { readonly artist: ArtistCard }) {
  const row = usePageRow("artist", artist, { kind: "artist", artist });
  const voiceOver = useArtistVoiceOver(artist);

  // The tile is the button, so VoiceOver reaches it; the menu's trigger is a view inside it.
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={artist.name}
      accessibilityHint={row.accessibilityHint}
      accessibilityActions={voiceOver.map(({ name, label }) => ({ name, label }))}
      onAccessibilityAction={(event) =>
        voiceOver.find(({ name }) => name === event.nativeEvent.actionName)?.run()
      }
      {...row.press}
      className="w-ios-128 active:opacity-70"
    >
      {row.menuAround(
        <View className="w-full items-center gap-2">
          <Artwork
            url={artist.artUrl}
            recyclingKey={artist.id}
            className="size-ios-128 rounded-full"
          />
          <Text variant="bodyStrong" numberOfLines={1} className="text-center">
            {artist.name}
          </Text>
        </View>,
      )}
    </Pressable>
  );
}

/** A titled, sideways-scrolling row of artists; nothing when there are none. */
export function ArtistRail({
  title,
  artists,
  first = false,
}: {
  readonly title: string;
  readonly artists: ReadonlyArray<ArtistCard>;
  readonly first?: boolean;
}) {
  if (artists.length === 0) return null;

  return (
    <View>
      <SectionHeader title={title} first={first} />
      <FlatList
        horizontal
        data={artists}
        keyExtractor={(artist) => artist.id}
        renderItem={({ item }) => <ArtistTile artist={item} />}
        showsHorizontalScrollIndicator={false}
        removeClippedSubviews={false}
        className="bleed-page overflow-visible"
        contentContainerClassName="gap-3 px-page tablet:gap-4"
        initialNumToRender={4}
        windowSize={3}
      />
    </View>
  );
}
