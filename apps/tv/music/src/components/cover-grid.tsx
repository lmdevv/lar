import type { CubeCovers } from "@lar-media/tv-ui/cube";
import { TV_MARGIN_X, TV_MARGIN_Y } from "@lar-media/tv-ui/layout";
import { ART_BLEED, FocusArt } from "@lar-media/tv-ui/shelf";
import type { ReactElement } from "react";
import { FlatList, StyleSheet } from "react-native";

/** Square cover size for six-column Library grids. */
const GRID_COVER_SIZE = 260;

const COLUMNS = 6;

const COLUMN_GAP = 40;

const ROW_GAP = 32;

/** One square, circular, or cube artwork tile in a six-column grid. */
export interface CoverGridItem {
  readonly id: string;
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly imageUrl: string | undefined;
  readonly covers?: CubeCovers | null | undefined;
  readonly round?: boolean | undefined;
  readonly onPress: () => void;
}

/** Props for `CoverGrid`. */
export interface CoverGridProps {
  readonly items: ReadonlyArray<CoverGridItem>;
  readonly footer?: ReactElement | undefined;
  readonly onEndReached?: (() => void) | undefined;
}

/** Six-column grid of 260pt covers with 40pt gaps spanning margin to margin. */
export function CoverGrid({ items, footer, onEndReached }: CoverGridProps) {
  return (
    <FlatList
      data={items}
      numColumns={COLUMNS}
      keyExtractor={(item) => item.id}
      showsVerticalScrollIndicator={false}
      ListFooterComponent={footer}
      onEndReached={onEndReached}
      onEndReachedThreshold={0.4}
      columnWrapperStyle={styles.row}
      contentContainerStyle={styles.grid}
      renderItem={({ item }) => (
        <FocusArt
          title={item.title}
          subtitle={item.subtitle}
          imageUrl={item.imageUrl}
          covers={item.covers}
          width={GRID_COVER_SIZE}
          height={GRID_COVER_SIZE}
          caption="below"
          round={item.round}
          onPress={item.onPress}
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
