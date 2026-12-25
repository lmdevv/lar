import { useStationArtwork } from "@lar-media/player/radio";
import { AudioLinesIcon, PauseIcon, StarIcon } from "lucide-react";
import { memo } from "react";
import type { PointerEvent } from "react";

import { ArtistAvatar } from "@/components/library/artist-avatar";
import { Artwork } from "@/components/library/artwork";
import { Tooltip } from "@/components/ui/tooltip";
import { StationArt } from "@/components/radio/stations";
import { formatDuration } from "@/lib/format";
import { cn } from "@/lib/utils";

import { titleOf } from "./items";
import type { Item, StationSource } from "./items";

/** Whether a row represents the currently playing or paused item. */
export type RowLiveState = "playing" | "paused" | null;

function StationThumb({
  source,
  live,
}: {
  readonly source: StationSource;
  readonly live: boolean;
}) {
  const stationuuid =
    source.kind === "directory"
      ? source.entry.faviconUrl === null
        ? null
        : source.entry.stationuuid
      : source.station.stationuuid;

  const artUrl = source.kind === "directory" ? null : source.station.artUrl;
  const name = source.kind === "directory" ? source.entry.name : source.station.name;
  const cover = useStationArtwork(stationuuid, artUrl);

  return (
    <StationArt
      name={name}
      artUrl={cover}
      className={cn("size-7.5 rounded-[5px]", live && "ring-1 ring-inset ring-accent/80")}
    />
  );
}

function Thumb({ item, live }: { readonly item: Item; readonly live: boolean }) {
  switch (item.kind) {
    case "now":
    case "track":
      return (
        <Artwork
          url={item.track.artUrl}
          seed={item.track.albumId}
          className={cn("size-7.5 rounded-[5px]", live && "ring-1 ring-inset ring-accent/80")}
        />
      );
    case "album":
      return (
        <Artwork url={item.album.artUrl} seed={item.album.id} className="size-7.5 rounded-[5px]" />
      );
    case "artist":
      return <ArtistAvatar artist={item.artist} size="xs" className="size-7.5" />;
    case "playlist":
      return (
        <Artwork
          url={item.playlist.artUrls[0] ?? null}
          seed={item.playlist.id}
          className="size-7.5 rounded-[5px]"
        />
      );
    case "station":
      return <StationThumb source={item.source} live={live} />;
    case "action": {
      const icon = (
        <span className="flex size-7.5 shrink-0 items-center justify-center text-text-muted">
          <item.icon aria-hidden className="size-4.5" />
        </span>
      );

      return item.shortcut === undefined ? (
        icon
      ) : (
        <Tooltip label={item.title} shortcut={item.shortcut}>
          {icon}
        </Tooltip>
      );
    }

    default:
      return null;
  }
}

/** An option identified by the search field's active descendant and scrolled into view by index. */
export const ItemRow = memo(function ItemRow({
  item,
  index,
  active,
  detail,
  divider,
  liveState,
  onPointerMove,
  onSelect,
}: {
  readonly item: Item;
  readonly index: number;
  readonly active: boolean;
  readonly detail: string | null;
  readonly divider: boolean;
  readonly liveState: RowLiveState;
  readonly onPointerMove: (index: number, event: PointerEvent<HTMLDivElement>) => void;
  readonly onSelect: (index: number) => void;
}) {
  const duration = item.kind === "track" ? formatDuration(item.track.durationMs) : null;

  const favorite =
    item.kind === "station" && item.source.kind === "saved" && item.source.station.favorite;

  return (
    <>
      {divider ? <div aria-hidden className="mx-2.5 my-1.25 h-px shrink-0 bg-border" /> : null}
      <div
        id={`command-${item.id}`}
        role="option"
        aria-selected={active}
        data-index={index}
        tabIndex={-1}
        onPointerMove={(event) => onPointerMove(index, event)}
        onClick={() => onSelect(index)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onSelect(index);
        }}
        className={cn(
          "flex min-h-10.75 shrink-0 cursor-pointer items-center gap-2.5 rounded-md px-2.5 outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
          active ? "bg-text/10" : "hover:bg-text/5",
        )}
      >
        <span className="sr-only">
          {item.section === "Now playing" ? "Now playing" : item.kind}
        </span>
        <Thumb item={item} live={liveState === "playing"} />
        <span
          className={cn(
            "truncate font-sans text-base/sm font-medium text-text",
            detail !== null && "max-w-[63%] shrink-0",
          )}
        >
          {titleOf(item)}
        </span>
        {detail === null ? null : (
          <span className="min-w-0 shrink truncate font-sans text-xs/xs text-text-muted">
            {detail}
          </span>
        )}
        <span className="grow" />
        {duration === null ? null : (
          <span className="shrink-0 font-mono text-xs/xs tabular-nums text-text-muted">
            {duration}
          </span>
        )}
        {liveState === "playing" ? (
          <AudioLinesIcon aria-hidden className="size-4 shrink-0 text-accent" />
        ) : liveState === "paused" ? (
          <PauseIcon aria-hidden className="size-3.5 shrink-0 text-text-muted" />
        ) : favorite ? (
          <StarIcon aria-hidden className="size-3.5 shrink-0 fill-accent text-accent" />
        ) : null}
      </div>
    </>
  );
});
