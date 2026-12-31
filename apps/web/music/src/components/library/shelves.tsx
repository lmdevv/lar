import { mixId } from "@lar-media/player/home-shelves";
import type { HomeShelf, Mix } from "@lar-media/player/home-shelves";
import { cn } from "@/lib/utils";
import type { LinkProps } from "@tanstack/react-router";
import { PlayIcon } from "lucide-react";
import { memo, useId } from "react";
import type { ReactNode } from "react";

import { Spinner } from "@/components/ui/spinner";
import { useMixes } from "@/lib/mixes-context";
import type { Track } from "@/lib/models";

import { Artwork } from "./artwork";
import { SectionHeader } from "./cards";
import { TrackList, householdRows } from "./track-list";

/** Each Home shelf's title, the same on the web and in the iOS app. */
export const SHELF_TITLES: Readonly<Record<HomeShelf["kind"], string>> = {
  rotation: "Back in rotation",
  onRepeat: "On repeat",
  topArtists: "Top artists",
  mixes: "Made for you",
  added: "Recently added",
  forgotten: "Forgotten favorites",
  neverPlayed: "Never played",
};

/** How many songs a song shelf shows; a row still plays the whole shelf from its song. */
const SHELF_SONGS = 5;

export function Shelf({
  title,
  to,
  children,
}: {
  readonly title: string;
  readonly to?: LinkProps["to"];
  readonly children: ReactNode;
}) {
  const id = useId();

  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <SectionHeader id={id} title={title} to={to} />
      {children}
    </section>
  );
}

/**
 * A shelf of songs: its first few as the song rows the rest of the app shows, each with its menu.
 * A row plays the whole shelf from its song, including the songs the shelf leaves out.
 */
export function SongShelf({
  title,
  songs,
}: {
  readonly title: string;
  readonly songs: ReadonlyArray<Track>;
}) {
  return (
    <Shelf title={title}>
      <TrackList
        tracks={songs}
        rows={SHELF_SONGS}
        variant="list"
        format={false}
        header={false}
        label={title}
        rowActions={householdRows}
      />
    </Shelf>
  );
}

/** One mix: its art and title, which play it; a spinner on the art while its songs load. */
const MixTile = memo(function MixTile({
  mix,
  reading,
  onPlay,
}: {
  readonly mix: Mix;
  readonly reading: boolean;
  readonly onPlay: (mix: Mix) => void;
}) {
  return (
    <button
      type="button"
      aria-label={`Play ${mix.title}`}
      aria-busy={reading ? true : undefined}
      onClick={() => onPlay(mix)}
      className="group/mix flex min-w-0 flex-col gap-2.5 text-left outline-none"
    >
      <Artwork
        url={mix.artUrl}
        seed={mixId(mix)}
        className="aspect-square w-full rounded-md group-focus-visible/mix:ring-2 group-focus-visible/mix:ring-ring/50"
      >
        <span
          aria-hidden
          className={cn(
            "absolute right-2.5 bottom-2.5 flex size-row items-center justify-center rounded-full bg-text text-text-inverse shadow-md transition-opacity",
            reading
              ? "opacity-100"
              : "opacity-0 group-hover/mix:opacity-100 group-focus-visible/mix:opacity-100",
          )}
        >
          {reading ? (
            <Spinner className="size-4" />
          ) : (
            <PlayIcon className="size-4 translate-x-px" fill="currentColor" strokeWidth={0} />
          )}
        </span>
      </Artwork>
      <span className="truncate font-sans text-base/sm font-medium text-text">{mix.title}</span>
    </button>
  );
});

/** A shelf of mixes: a tile for each, which plays it. */
export function MixShelf({
  title,
  mixes,
}: {
  readonly title: string;
  readonly mixes: ReadonlyArray<Mix>;
}) {
  const { reading, playMix } = useMixes();

  return (
    <Shelf title={title}>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:gap-5 xl:grid-cols-6">
        {mixes.map((mix) => (
          <MixTile key={mixId(mix)} mix={mix} reading={reading === mixId(mix)} onPlay={playMix} />
        ))}
      </div>
    </Shelf>
  );
}
