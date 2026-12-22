import type { SavedStation, useRadioLibrary } from "@lar-media/player/radio";
import { useBroadcast, useStationArtwork } from "@lar-media/player/radio";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import {
  EllipsisIcon,
  HeartIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  RadioIcon,
  Trash2Icon,
  UsersIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";

import { PlayingBars } from "@/components/library/artwork";
import { Button, buttonClassName } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";
import { placeholderGradient } from "@/lib/art";
import { cn } from "@/lib/utils";
import type { StationAction } from "./station-dialog";

/** Search and the Radio page share the same paginated collection. */
export const stationsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

/**
 * Picks how a station image fills a square frame. Tiny favicons stay centered as a crisp emblem
 * instead of stretching across large cover cards or full-screen Now Playing; wide wordmarks stay
 * unclipped.
 */
export const stationArtFit = (
  covers: boolean,
  width: number,
  height: number,
): "cover" | "contain" | "emblem" => {
  if (!covers || width <= 0 || height <= 0) return "cover";
  const longest = Math.max(width, height);
  const shortest = Math.min(width, height);

  if (longest < 96) return "emblem";

  if (longest / shortest > 2.2) return "contain";

  return "cover";
};

const STATION_ART_CLASS = {
  emblem: "size-[42%] max-h-24 max-w-24 rounded-lg object-contain shadow-sm",
  contain: "absolute inset-0 size-full object-contain p-3",
  cover: "absolute inset-0 size-full object-cover",
} as const;

/** An embedded station image or a local placeholder that never contacts the broadcaster. */
export function StationArt({
  name,
  artUrl,
  covers = false,
  className,
  children,
}: {
  readonly name: string;
  readonly artUrl: string | null;
  readonly covers?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const [failed, setFailed] = useState<string | null>(null);

  const [natural, setNatural] = useState<{
    readonly url: string;
    readonly width: number;
    readonly height: number;
  } | null>(null);

  const fit =
    natural !== null && natural.url === artUrl
      ? stationArtFit(covers, natural.width, natural.height)
      : "cover";

  const imageClassName = STATION_ART_CLASS[fit];

  return (
    <span
      className={cn(
        "relative grid shrink-0 place-items-center overflow-hidden rounded-md",
        covers ? "aspect-square w-full" : "size-12",
        className,
      )}
      style={{ backgroundImage: placeholderGradient(name) }}
    >
      {artUrl === null || artUrl === failed ? (
        <RadioIcon aria-hidden className="size-1/2 text-white drop-shadow-sm" />
      ) : (
        <img
          src={artUrl}
          alt=""
          className={imageClassName}
          onLoad={(event) =>
            setNatural({
              url: artUrl,
              width: event.currentTarget.naturalWidth,
              height: event.currentTarget.naturalHeight,
            })
          }
          onError={() => setFailed(artUrl)}
        />
      )}
      {children}
    </span>
  );
}

/** The whole label and artwork play a station. The menu and favorite are independent controls. */
export function StationRow({
  name,
  stationuuid,
  artUrl = null,
  detail,
  active,
  action,
  children,
  covers = false,
}: {
  readonly name: string;
  readonly stationuuid: SavedStation["stationuuid"];
  readonly artUrl?: string | null;
  readonly detail: ReactNode;
  readonly active: boolean;
  readonly action: {
    readonly label: string;
    readonly run: () => void;
    readonly disabled?: boolean;
  };
  readonly children: ReactNode;
  readonly covers?: boolean;
}) {
  const cover = useStationArtwork(stationuuid, artUrl);
  const Icon = active ? PauseIcon : PlayIcon;

  return (
    <li
      className={cn(
        "relative flex min-w-0 gap-1",
        covers ? "items-end" : "items-center border-b border-border py-2.5 last:border-none",
      )}
    >
      <button
        type="button"
        aria-label={action.label + " " + name}
        onClick={action.run}
        disabled={action.disabled}
        className={cn(
          "group flex min-w-0 flex-1 cursor-pointer rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:cursor-wait",
          covers ? "flex-col gap-2.5" : "items-center gap-3.5",
        )}
      >
        <StationArt name={name} artUrl={cover} covers={covers}>
          <span className="absolute inset-0 grid place-items-center bg-black/40 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
            <Icon aria-hidden fill="currentColor" className="size-5 text-white" />
          </span>
        </StationArt>
        <span className={cn("flex min-w-0 flex-col gap-1", covers ? "w-full pr-8" : "flex-1")}>
          <span className="flex items-center gap-2">
            <span className="truncate font-sans text-base/sm font-semibold text-text">{name}</span>
            {active ? <PlayingBars /> : null}
          </span>
          <span className="truncate font-sans text-sm/xs text-text-muted">{detail}</span>
        </span>
      </button>
      {children}
    </li>
  );
}

/** The same saved-station actions appear in the library and local search matches. */
export function SavedStations({
  library,
  stations,
  open,
  covers = false,
}: {
  readonly library: ReturnType<typeof useRadioLibrary>;
  readonly stations: ReadonlyArray<SavedStation>;
  readonly open: (action: StationAction) => void;
  readonly covers?: boolean;
}) {
  const live = useBroadcast();

  return (
    <ul
      className={
        covers
          ? "grid grid-cols-[repeat(auto-fill,minmax(min(100%,10rem),1fr))] gap-x-5 gap-y-6 py-4"
          : undefined
      }
    >
      {stations.map((station) => {
        const current = live?.station.id === station.id;
        const playing = current && live.canPause;
        const favorite = station.favorite ? "Unfavorite" : "Favorite";

        return (
          <StationRow
            key={station.id}
            name={station.name}
            stationuuid={station.stationuuid}
            artUrl={station.artUrl}
            covers={covers}
            detail={
              current && live.status === "playing" ? (
                <>
                  <span className="font-semibold text-accent">Live</span>
                  {live.title !== null ? " · " + live.title : ""}
                </>
              ) : station.shared ? (
                "Household"
              ) : (
                "Private"
              )
            }
            active={playing}
            action={{
              label: playing ? "Pause" : "Play",
              run: () => (current ? void live.toggle() : library.tune(station)),
            }}
          >
            <Tooltip label={favorite}>
              <Button
                variant="icon"
                size="icon"
                aria-pressed={station.favorite}
                className={covers ? "absolute top-2 right-2 size-8 bg-bg/95 shadow-sm" : undefined}
                aria-label={favorite + " " + station.name}
                disabled={library.busy}
                onClick={() => void library.favorite(station)}
              >
                <HeartIcon
                  fill={station.favorite ? "currentColor" : "none"}
                  className={station.favorite ? "text-accent" : "text-text-muted"}
                />
              </Button>
            </Tooltip>
            {library.canManage && station.canEdit ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  aria-label={"More actions for " + station.name}
                  className={buttonClassName({
                    variant: "icon",
                    size: "icon",
                    className: cn(
                      "data-popup-open:bg-surface",
                      covers && "absolute right-0 bottom-0",
                    ),
                  })}
                >
                  <EllipsisIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem onClick={() => open({ kind: "edit", station })}>
                    <PencilIcon />
                    Edit station
                  </DropdownMenuItem>
                  {station.ownerId === library.userId ? (
                    <DropdownMenuItem onClick={() => open({ kind: "share", station })}>
                      <UsersIcon />
                      Household access
                    </DropdownMenuItem>
                  ) : null}
                  <DropdownMenuSeparator />
                  <DropdownMenuItem tone="danger" onClick={() => open({ kind: "remove", station })}>
                    <Trash2Icon />
                    Remove station
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
          </StationRow>
        );
      })}
    </ul>
  );
}
