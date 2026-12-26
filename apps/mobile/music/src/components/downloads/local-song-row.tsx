import type { LocalCopy } from "@/downloads/sync";
import { View } from "react-native";

import { Row } from "@/components/ui/row";
import { creditText } from "@lar-media/music-core/credits";
import { formatBytes } from "@lar-media/music-core/format";

import { TrackDownloadGlyph } from "./download-glyphs";
import { RemovableRow } from "./removable-row";

/** One downloaded song; it plays on tap. */
export function LocalSongRow({
  copy,
  active,
  showSize = false,
  onPress,
  onRemove,
}: {
  readonly copy: LocalCopy;
  readonly active: boolean;
  /** D10 lists the space each song takes. */
  readonly showSize?: boolean;
  readonly onPress: () => void;
  /** Opens the Remove download sheet; Downloaded gives it only to a song downloaded on its own. */
  readonly onRemove?: (() => void) | undefined;
}) {
  const { title } = copy.track;
  const artist = creditText(copy.track);

  return (
    <RemovableRow
      label={`${title}, ${artist}`}
      resetKey={copy.track.id}
      onPress={onPress}
      onRemove={onRemove}
    >
      {(press) => (
        <View className="px-page">
          <Row
            title={title}
            subtitle={artist}
            subtitleGlyph={<TrackDownloadGlyph state="downloaded" />}
            leading={{ kind: "art", url: copy.artUri, recyclingKey: copy.track.id }}
            detail={showSize ? { text: formatBytes(copy.bytes), variant: "mono" } : undefined}
            active={active}
            {...press}
          />
        </View>
      )}
    </RemovableRow>
  );
}
