import { artworkUrl } from "@lar-media/movies-core/artwork";
import type { TitleCard } from "@lar-media/movies-core/catalog";
import { useServer } from "@lar-media/mobile-core/connection";
import { TvAmbientBackdrop } from "@lar-media/tv-ui/backdrop";
import { FocusButton } from "@lar-media/tv-ui/controls";
import { FocusGrid } from "@lar-media/tv-ui/grid";
import { TV_MARGIN_X } from "@lar-media/tv-ui/layout";
import { FocusArt } from "@lar-media/tv-ui/shelf";
import { router } from "expo-router";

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
  /** Loads the titles that failed to follow these, offered under the last row. */
  readonly onRetryMore?: (() => void) | undefined;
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
export function TitleGrid({
  titles,
  takesFocus = false,
  onFocusTitle,
  onRetryMore,
}: TitleGridProps) {
  const server = useServer();

  return (
    <FocusGrid
      items={titles}
      columns={COLUMNS}
      columnGap={COLUMN_GAP}
      rowGap={ROW_GAP}
      takesFocus={takesFocus}
      footer={
        onRetryMore === undefined ? undefined : (
          <FocusButton label="Try loading more" onPress={onRetryMore} />
        )
      }
      renderItem={(item, focus) => (
        <FocusArt
          title={item.name}
          caption="below"
          imageUrl={artworkUrl(server.mediaUrl, item.artwork.poster, "poster")}
          width={POSTER_WIDTH}
          height={POSTER_WIDTH * 1.5}
          {...focus}
          onFocus={() => {
            focus.onFocus();
            onFocusTitle(item);
          }}
          onPress={() => router.push(titleRoute(item.id))}
        />
      )}
    />
  );
}
