import { cn } from "@lar-media/ui/lib/utils";
import { CheckIcon, CircleDotDashedIcon, HeartIcon, ImageOffIcon, PlayIcon } from "lucide-react";
import { memo, useMemo } from "react";
import type { MouseEvent } from "react";

import { FileImage } from "@/library/file-image";
import { useFile } from "@/library/pictures";

import { blurImage } from "./blur";
import { momentTitle } from "./dates";
import { useDaysLeft } from "./days-left";
import type { Tile, TileState } from "./tile";

/** What a person does to a tile, by its id. One object serves every tile, so tiles stay memoized. */
export interface TileActions {
  /** Pressed on the photo itself: opens it, or picks it while others are selected. */
  readonly press: (id: string, event: MouseEvent) => void;
  /** Pressed on its check. */
  readonly pick: (id: string, event: MouseEvent) => void;
}

const SECOND = 1000;

const MINUTE = 60;

const HOUR = 60 * MINUTE;

const twoDigits = (value: number): string => String(value).padStart(2, "0");

/** A video's length, such as `0:07`, `12:30`, or `1:02:03`. */
export const lengthOf = (durationMs: number): string => {
  const seconds = Math.round(durationMs / SECOND);
  const hours = Math.floor(seconds / HOUR);
  const minutes = Math.floor((seconds % HOUR) / MINUTE);
  const rest = twoDigits(seconds % MINUTE);

  return hours > 0 ? `${hours}:${twoDigits(minutes)}:${rest}` : `${minutes}:${rest}`;
};

const STATE_WORDS = {
  processing: ", not ready yet",
  ready: "",
  failed: ", can't be shown",
} as const satisfies Record<TileState, string>;

const KIND_WORDS = { photo: "Photo", video: "Video", live: "Live Photo" } as const;

/** A tile's accessible name, such as `Favorite video, 0:12, Wednesday, July 3, 2024 at 2:05 PM`. */
export const nameOfTile = (tile: Tile): string => {
  const word = KIND_WORDS[tile.live ? "live" : tile.kind];
  const kind = tile.favorite ? `Favorite ${tile.live ? word : tile.kind}` : word;

  const length =
    tile.kind === "video" && tile.durationMs !== null ? `, ${lengthOf(tile.durationMs)}` : "";

  return `${kind}${length}, ${momentTitle(tile.takenAt)}${STATE_WORDS[tile.state]}`;
};

/** A tile's picture, which fills what it is in: a blur first, or a sign that it can't be shown. */
export function TilePicture({ tile }: { readonly tile: Tile }) {
  const file = useFile(tile.thumb);
  const blur = useMemo(() => (tile.blur === null ? null : blurImage(tile.blur)), [tile.blur]);

  if (tile.state === "failed" || file.unreadable) {
    return (
      <span className="flex size-full items-center justify-center text-text-muted">
        <ImageOffIcon className="size-6" strokeWidth={1.5} aria-hidden />
      </span>
    );
  }

  const background = blur === null ? undefined : { backgroundImage: `url("${blur}")` };

  if (file.address === null) {
    return <span className="block size-full bg-cover bg-center" style={background} />;
  }

  return (
    <FileImage
      file={file}
      className="block size-full bg-cover bg-center object-cover [-webkit-touch-callout:none]"
      style={background}
    />
  );
}

/**
 * One photo in its row: the photo, which opens it, and where it can be selected the check for that.
 * Only one tile at a time is in the tab order; the arrow keys go to the others.
 *
 * @param picking - Whether any photo is selected, so every check shows.
 */
export const PhotoTile = memo(function PhotoTile({
  tile,
  left,
  width,
  selected,
  selectable,
  picking,
  tabbable,
  actions,
}: {
  readonly tile: Tile;
  readonly left: number;
  readonly width: number;
  readonly selected: boolean;
  readonly selectable: boolean;
  readonly picking: boolean;
  readonly tabbable: boolean;
  readonly actions: TileActions;
}) {
  const stays = useDaysLeft(tile.goesAt);

  return (
    <div
      role="gridcell"
      aria-selected={selectable ? selected : undefined}
      className="group/tile absolute inset-y-0 bg-surface focus-within:z-10"
      style={{ left, width }}
    >
      <button
        type="button"
        data-tile={tile.id}
        tabIndex={tabbable ? 0 : -1}
        aria-label={stays === null ? nameOfTile(tile) : `${nameOfTile(tile)}, ${stays.spoken}`}
        onClick={(event) => actions.press(tile.id, event)}
        className={cn(
          "absolute inset-0 cursor-pointer overflow-hidden outline-none focus-visible:ring-3 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-page",
          selected && "inset-2.5 rounded-control",
        )}
      >
        <TilePicture tile={tile} />
        {tile.durationMs === null ? null : (
          <span className="on-media absolute right-1.5 bottom-1 flex items-center gap-1 text-caption/caption font-semibold drop-shadow-md">
            {lengthOf(tile.durationMs)}
            <PlayIcon className="size-3 fill-current" aria-hidden />
          </span>
        )}
        {tile.live ? (
          <CircleDotDashedIcon
            className="on-media absolute right-1.5 bottom-1.5 size-4 drop-shadow-md"
            aria-hidden
          />
        ) : null}
        {stays === null ? null : (
          <span
            aria-hidden
            className="on-media absolute top-1.5 right-1.5 rounded-pill bg-dark-bg/50 px-2 py-0.5 text-caption/caption font-semibold"
          >
            {stays.short}
          </span>
        )}
        {tile.favorite ? (
          <HeartIcon
            className="on-media absolute bottom-1.5 left-1.5 size-4 fill-current drop-shadow-md"
            aria-hidden
          />
        ) : null}
      </button>
      {selectable ? (
        <button
          type="button"
          role="checkbox"
          aria-checked={selected}
          aria-label={`Select ${momentTitle(tile.takenAt)}`}
          tabIndex={-1}
          onClick={(event) => actions.pick(tile.id, event)}
          className={cn(
            "pointer-events-none absolute top-0 left-0 z-10 flex size-10 cursor-pointer items-center justify-center opacity-0 group-hover/tile:pointer-events-auto group-hover/tile:opacity-100 focus-visible:opacity-100",
            picking && "pointer-events-auto opacity-100",
          )}
        >
          <span
            className={cn(
              "on-media flex size-5.5 items-center justify-center rounded-pill border-control border-text bg-dark-bg/25 drop-shadow-sm",
              selected && "border-accent bg-accent",
            )}
          >
            {selected ? <CheckIcon className="size-3.5" strokeWidth={3} aria-hidden /> : null}
          </span>
        </button>
      ) : null}
    </div>
  );
});
