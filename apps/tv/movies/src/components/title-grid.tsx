import { artworkUrl } from "@lar-media/movies-core/artwork";
import type { TitleCard } from "@lar-media/movies-core/catalog";
import { useServer } from "@lar-media/mobile-core/connection";
import { TvAmbientBackdrop } from "@lar-media/tv-ui/backdrop";
import { TV_MARGIN_X, TV_MARGIN_Y } from "@lar-media/tv-ui/layout";
import { ART_BLEED, FocusArt } from "@lar-media/tv-ui/shelf";
import { router } from "expo-router";
import { FlatList, StyleSheet } from "react-native";

import { titleRoute } from "@/lib/routes";

const COLUMNS = 7;

/** Small enough for two rows and their names under the search field. */
const POSTER_WIDTH = 208;

const COLUMN_GAP = (1920 - 2 * TV_MARGIN_X - COLUMNS * POSTER_WIDTH) / (COLUMNS - 1);

const ROW_GAP = 24;

/** What a grid shows of a title. */
export type GridTitle = Pick<TitleCard, "id" | "name" | "artwork">;

/** Props for `TitleGrid`. */
export interface TitleGridProps {
  readonly titles: ReadonlyArray<GridTitle>;
  /** Gives the first poster focus when the grid appears. */
  readonly takesFocus?: boolean;
  readonly onFocusTitle: (title: GridTitle) => void;
}

/** Props for `GridBackdrop`. */
export interface GridBackdropProps {
  readonly title: GridTitle | undefined;
}

/** The colours of a grid's focused title, behind the whole screen. */
export function GridBackdrop({ title }: GridBackdropProps) {
  const server = useServer();
  const artwork = title?.artwork;

  return (
    <TvAmbientBackdrop
      dim={0.72}
      imageUrl={artworkUrl(server.mediaUrl, artwork?.backdrop ?? artwork?.poster ?? null, "card")}
    />
  );
}

/** Named posters in rows from margin to margin. */
export function TitleGrid({ titles, takesFocus = false, onFocusTitle }: TitleGridProps) {
  const server = useServer();

  return (
    <FlatList
      data={titles}
      numColumns={COLUMNS}
      keyExtractor={(title) => title.id}
      showsVerticalScrollIndicator={false}
      columnWrapperStyle={styles.row}
      contentContainerStyle={styles.grid}
      renderItem={({ item, index }) => (
        <FocusArt
          title={item.name}
          caption="below"
          imageUrl={artworkUrl(server.mediaUrl, item.artwork.poster, "poster")}
          width={POSTER_WIDTH}
          height={POSTER_WIDTH * 1.5}
          preferredFocus={takesFocus && index === 0}
          onFocus={() => onFocusTitle(item)}
          onPress={() => router.push(titleRoute(item.id))}
        />
      )}
    />
  );
}

const styles = StyleSheet.create({
  row: {
    gap: COLUMN_GAP,
  },
  grid: {
    paddingTop: ART_BLEED,
    paddingHorizontal: TV_MARGIN_X,
    paddingBottom: TV_MARGIN_Y,
    gap: ROW_GAP,
  },
});
