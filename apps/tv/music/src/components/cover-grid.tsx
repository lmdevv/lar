import type { CubeCovers } from "@lar-media/tv-ui/cube";
import { FocusGrid } from "@lar-media/tv-ui/grid";
import { FocusArt } from "@lar-media/tv-ui/shelf";
import type { ReactElement } from "react";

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
    <FocusGrid
      items={items}
      columns={COLUMNS}
      columnGap={COLUMN_GAP}
      rowGap={ROW_GAP}
      footer={footer}
      onEndReached={onEndReached}
      renderItem={(item, focus) => (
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
          {...focus}
        />
      )}
    />
  );
}
