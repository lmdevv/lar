import { usePlayer, usePlayerPosition } from "@lar-media/player/react";
import { Keys } from "@lar-media/ui/components/keys";
import { cn } from "@/lib/utils";
import { memo } from "react";
import type { MouseEvent, ReactNode } from "react";

import { Artwork } from "@/components/library/artwork";
import { artistCount, formatDuration, plural } from "@/lib/format";
import { HOTKEYS } from "@/lib/hotkeys";

import { titleOf } from "./items";
import type { Item } from "./items";

function Thumb({ item }: { readonly item: Item }) {
  switch (item.kind) {
    case "now":
    case "track":
      return (
        <Artwork url={item.track.artUrl} seed={item.track.albumId} className="size-8 rounded-xs" />
      );
    case "album":
      return <Artwork url={item.album.artUrl} seed={item.album.id} className="size-8 rounded-xs" />;
    case "artist":
      return <Artwork url={item.artist.artUrl} seed={item.artist.id} round className="size-8" />;
    case "playlist":
      return (
        <Artwork
          url={item.playlist.artUrls[0] ?? null}
          seed={item.playlist.id}
          className="size-8 rounded-xs"
        />
      );
    case "action":
      return (
        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-surface">
          <item.icon aria-hidden className="size-4" />
        </span>
      );
    default:
      return null;
  }
}

function NowSubtitle({ artist }: { readonly artist: string }) {
  const player = usePlayer();
  const position = usePlayerPosition();

  return `${player.status === "playing" ? "Playing" : "Paused"} at ${formatDuration(position)} · ${artist}`;
}

/**
 * One option in the menu's list, with its section header when it starts a section. The row's
 * element ID is `command-<item id>`, which the search field names as its active descendant.
 * Memoized, so typing re-renders only the rows whose item or selection changed.
 *
 * @param index - Position in the list, written to `data-index` so the list can scroll to it.
 * @param header - The section name to show above the row, or null inside a section.
 * @param onHover - Called with the row's index when the pointer moves over it.
 * @param onSelect - Called with the row's index when it is clicked, or on Enter while it has focus.
 */
export const ItemRow = memo(function ItemRow({
  item,
  index,
  active,
  header,
  onHover,
  onSelect,
}: {
  readonly item: Item;
  readonly index: number;
  readonly active: boolean;
  readonly header: string | null;
  readonly onHover: (index: number, event: MouseEvent<HTMLDivElement>) => void;
  readonly onSelect: (index: number) => void;
}) {
  const subtitle = ((): ReactNode => {
    switch (item.kind) {
      case "now":
        return <NowSubtitle artist={item.track.artist} />;
      case "album":
        return `Album · ${item.album.artist}${item.album.year === null ? "" : ` · ${item.album.year}`}`;
      case "artist":
        return `Artist · ${artistCount(item.artist)}`;
      case "track":
        return `Song · ${item.track.album} · ${formatDuration(item.track.durationMs)}`;
      case "playlist":
        return `Playlist · ${plural(item.playlist.trackCount, "song")}`;
      case "action":
        return null;
    }

    return null;
  })();

  return (
    <>
      {header === null ? null : (
        <span
          className={cn(
            "px-2.5 pb-1.5 font-sans text-xs/xs font-semibold text-text-muted",
            index === 0 ? "pt-2" : "pt-3",
          )}
        >
          {header}
        </span>
      )}
      <div
        id={`command-${item.id}`}
        role="option"
        aria-selected={active}
        data-index={index}
        tabIndex={-1}
        onMouseMove={(event) => onHover(index, event)}
        onClick={() => onSelect(index)}
        onKeyDown={(event) => {
          if (event.key === "Enter") onSelect(index);
        }}
        className={cn(
          "flex shrink-0 cursor-pointer items-center gap-3 rounded-md px-2.5",
          subtitle === null ? "h-11" : "h-12",
          active && "bg-surface",
        )}
      >
        <Thumb item={item} />
        <span className="flex min-w-0 grow flex-col gap-px">
          <span
            className={cn(
              "truncate font-sans text-base/sm text-text",
              subtitle !== null && "font-medium",
            )}
          >
            {titleOf(item)}
          </span>
          {subtitle === null ? null : (
            <span className="truncate font-sans text-xs/xs text-text-muted">{subtitle}</span>
          )}
        </span>
        {item.kind === "action" && item.shortcut !== undefined ? (
          <Keys hotkey={item.shortcut} />
        ) : active ? (
          <Keys hotkey={HOTKEYS["command-menu.enter"].defaultHotkey} />
        ) : null}
      </div>
    </>
  );
});
