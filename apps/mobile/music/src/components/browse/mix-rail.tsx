import { describeFailure } from "@lar-media/mobile-core/failure";
import { useRef, useState } from "react";
import { ActivityIndicator, Alert, FlatList, Pressable, View } from "react-native";

import { Artwork } from "@/components/ui/artwork";
import { SectionHeader } from "@/components/ui/section-header";
import { Text } from "@/components/ui/text";
import { localDay, mixId } from "@/lib/home-shelves";
import type { Mix } from "@/lib/models";
import { useMusic } from "@/lib/platform";
import { useThemeColor } from "@/lib/theme-color";

import { usePlayList } from "./play";

const EMPTY_MIX = "There are no songs to play in this mix right now.";

/** Which mix is reading its songs, and the tap that plays a mix. */
interface MixPlayer {
  /** The `mixId` of the mix whose songs are on their way, or null. */
  readonly reading: string | null;
  readonly play: (mix: Mix) => void;
}

/**
 * Plays a mix: reads its songs for today on this phone, then plays them in the order they came,
 * shuffle off. A tap while a mix reads does nothing. A failed read, or a mix with no songs, says so
 * in an alert, as a menu's failed Play does.
 */
const useMixPlayer = (): MixPlayer => {
  const music = useMusic();
  const { playAll } = usePlayList();
  const [reading, setReading] = useState<string | null>(null);
  // Two taps can land before the first one's render, so the guard can't wait for `reading`.
  const busy = useRef(false);

  return {
    reading,
    play: (mix) => {
      if (busy.current) return;

      busy.current = true;
      setReading(mixId(mix));

      const read = async (): Promise<void> => {
        try {
          const { trackIds } = await music.library.mix({
            kind: mix.kind,
            key: mix.key,
            day: localDay(Date.now()),
          });

          if (trackIds.length === 0) Alert.alert(mix.title, EMPTY_MIX);
          else playAll(trackIds, false);
        } catch (cause) {
          Alert.alert(mix.title, describeFailure(cause));
        } finally {
          busy.current = false;
          setReading(null);
        }
      };

      void read();
    },
  };
};

function Reading() {
  const color = useThemeColor("--color-text");

  return (
    <View className="absolute inset-0 items-center justify-center bg-canvas/60">
      <ActivityIndicator size="small" color={color} />
    </View>
  );
}

/** One mix as a tile: its art and title. A tap plays it and opens nothing. */
function MixTile({
  mix,
  reading,
  onPress,
}: {
  readonly mix: Mix;
  readonly reading: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={mix.title}
      accessibilityHint="Plays the mix"
      accessibilityState={{ busy: reading }}
      onPress={onPress}
      className="w-ios-168 gap-2 active:opacity-70"
    >
      <View className="size-ios-168 overflow-hidden rounded-lg">
        <Artwork url={mix.artUrl} recyclingKey={mixId(mix)} className="size-full" />
        {reading ? <Reading /> : null}
      </View>
      <Text variant="bodyStrong" numberOfLines={1}>
        {mix.title}
      </Text>
    </Pressable>
  );
}

/** A titled, sideways-scrolling row of mixes; nothing when there are none. */
export function MixRail({
  title,
  mixes,
  first = false,
}: {
  readonly title: string;
  readonly mixes: ReadonlyArray<Mix>;
  readonly first?: boolean;
}) {
  const player = useMixPlayer();

  if (mixes.length === 0) return null;

  return (
    <View>
      <SectionHeader title={title} first={first} />
      <FlatList
        horizontal
        data={mixes}
        keyExtractor={mixId}
        extraData={player.reading}
        renderItem={({ item }) => (
          <MixTile
            mix={item}
            reading={player.reading === mixId(item)}
            onPress={() => player.play(item)}
          />
        )}
        showsHorizontalScrollIndicator={false}
        className="bleed-page"
        contentContainerClassName="gap-3 px-page tablet:gap-4"
        initialNumToRender={3}
        windowSize={3}
      />
    </View>
  );
}
