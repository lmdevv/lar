/**
 * Artwork in rows from margin to margin, for screens that browse down instead of across.
 */
import { useMemo, useRef, useState } from "react";
import type { ReactElement, ReactNode, RefObject } from "react";
import { FlatList, StyleSheet, View } from "react-native";

import { TV_MARGIN_X, TV_MARGIN_Y } from "./layout";
import { ART_BLEED } from "./shelf";

/** What a grid's artwork spreads so the grid can follow and restore focus. */
export interface GridFocus {
  readonly preferredFocus: boolean;
  readonly onFocus: () => void;
  readonly onBlur: () => void;
}

/** Props for `FocusGrid`. */
export interface FocusGridProps<Item extends { readonly id: string }> {
  readonly items: ReadonlyArray<Item>;
  readonly columns: number;
  readonly columnGap: number;
  readonly rowGap: number;
  /** Gives the first artwork focus when the grid appears. */
  readonly takesFocus?: boolean | undefined;
  readonly renderItem: (item: Item, focus: GridFocus) => ReactNode;
  readonly footer?: ReactElement | undefined;
  readonly onEndReached?: (() => void) | undefined;
}

/**
 * A virtualized grid that keeps focus while its items change. `FlatList`'s own `numColumns` keys a
 * row by the items in it, so an added item or a next page that fills the last row rebuilds the row
 * and drops the focused artwork. Rows here are keyed by position and artwork by id, and artwork that
 * a change moves to another row takes its focus back there.
 */
export function FocusGrid<Item extends { readonly id: string }>({
  items,
  columns,
  columnGap,
  rowGap,
  takesFocus = false,
  renderItem,
  footer,
  onEndReached,
}: FocusGridProps<Item>) {
  const focusedId = useRef<string | null>(null);
  /** Once artwork had focus, an item that becomes first later does not take it. */
  const [entered, setEntered] = useState(false);

  const rows = useMemo(
    () =>
      Array.from({ length: Math.ceil(items.length / columns) }, (_, row) =>
        items.slice(row * columns, (row + 1) * columns),
      ),
    [items, columns],
  );

  return (
    <FlatList
      data={rows}
      keyExtractor={(_, row) => String(row)}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[styles.grid, { gap: rowGap }]}
      ListFooterComponent={footer}
      onEndReached={onEndReached}
      onEndReachedThreshold={0.4}
      renderItem={({ item: row, index }) => (
        <View style={[styles.row, { gap: columnGap }]}>
          {row.map((item, column) => (
            <GridCell
              key={item.id}
              item={item}
              focusedId={focusedId}
              first={takesFocus && !entered && index === 0 && column === 0}
              onEnter={() => setEntered(true)}
              renderItem={renderItem}
            />
          ))}
        </View>
      )}
    />
  );
}

interface GridCellProps<Item extends { readonly id: string }> {
  readonly item: Item;
  /** The artwork that holds focus, which outlives the cell that shows it. */
  readonly focusedId: RefObject<string | null>;
  readonly first: boolean;
  readonly onEnter: () => void;
  readonly renderItem: (item: Item, focus: GridFocus) => ReactNode;
}

function GridCell<Item extends { readonly id: string }>({
  item,
  focusedId,
  first,
  onEnter,
  renderItem,
}: GridCellProps<Item>) {
  // A cell that mounts for the focused artwork replaces the one in the row it left.
  const [restores, setRestores] = useState(() => focusedId.current === item.id);

  return renderItem(item, {
    preferredFocus: first || restores,
    onFocus: () => {
      focusedId.current = item.id;
      setRestores(false);
      onEnter();
    },
    onBlur: () => {
      if (focusedId.current === item.id) focusedId.current = null;
    },
  });
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
  },
  grid: {
    paddingTop: ART_BLEED,
    paddingHorizontal: TV_MARGIN_X,
    paddingBottom: TV_MARGIN_Y,
  },
});
