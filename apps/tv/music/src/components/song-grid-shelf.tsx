import { creditText } from "@lar-media/music-core/credits";
import { artSource } from "@lar-media/music-core/media-url";
import type { Track, TrackId } from "@lar-media/music-core/models";
import { FocusRow } from "@lar-media/tv-ui/controls";
import { TV_MARGIN_X } from "@lar-media/tv-ui/layout";
import { useTvTheme } from "@lar-media/tv-ui/theme";
import { TYPE } from "@lar-media/tv-ui/type";
import { StyleSheet, Text, TVFocusGuideView, View } from "react-native";

import { songGridColumns } from "@/lib/shelves";

const THUMB_ART_PX = 256;

const CARD_ART_PX = 512;

const GRID_COLUMNS = 3;

const GRID_ROWS = 2;

const COLUMN_GAP = 56;

/** Props for `SongGridShelf`. */
export interface SongGridShelfProps {
  readonly title: string;
  readonly songs: ReadonlyArray<Track>;
  readonly mediaUrl: string;
  readonly playingTrackId: TrackId | undefined;
  readonly preferredFirst?: boolean | undefined;
  readonly onOffset?: ((y: number) => void) | undefined;
  readonly onFocusSong: (artUrl: string | undefined) => void;
  readonly onPlaySong: (index: number) => void;
}

/**
 * Titled three-column by two-row grid of song rows for Home shelves so song shelves stand apart
 * from square cover shelves at a glance.
 */
export function SongGridShelf({
  title,
  songs,
  mediaUrl,
  playingTrackId,
  preferredFirst = false,
  onOffset,
  onFocusSong,
  onPlaySong,
}: SongGridShelfProps) {
  const theme = useTvTheme();

  if (songs.length === 0) return null;

  const columns = songGridColumns(songs, GRID_COLUMNS, GRID_ROWS);

  return (
    <View onLayout={(event) => onOffset?.(event.nativeEvent.layout.y)}>
      <Text style={[TYPE.heading, styles.title, { color: theme.text }]}>{title}</Text>
      <TVFocusGuideView autoFocus style={styles.columns}>
        {columns.map((cells, columnIndex) => (
          <View key={columnIndex} style={styles.column}>
            {cells.map(({ item: song, index }) => {
              const artist = creditText(song).trim();

              return (
                <FocusRow
                  key={song.id}
                  leadingImageUrl={artSource(mediaUrl, song.artUrl, THUMB_ART_PX)?.uri ?? null}
                  title={song.title}
                  subtitle={artist === "" ? undefined : artist}
                  playing={playingTrackId === song.id}
                  preferredFocus={preferredFirst && index === 0}
                  onFocus={() => onFocusSong(artSource(mediaUrl, song.artUrl, CARD_ART_PX)?.uri)}
                  onPress={() => onPlaySong(index)}
                />
              );
            })}
          </View>
        ))}
      </TVFocusGuideView>
    </View>
  );
}

const styles = StyleSheet.create({
  title: {
    marginTop: 10,
    marginLeft: TV_MARGIN_X,
    marginBottom: 4,
  },
  columns: {
    paddingHorizontal: TV_MARGIN_X,
    flexDirection: "row",
    gap: COLUMN_GAP,
  },
  column: {
    flex: 1,
  },
});
