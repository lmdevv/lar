import { mixId } from "@lar-media/player/home-shelves";
import type { HomeShelf, Mix } from "@lar-media/player/home-shelves";
import { cn } from "@/lib/utils";
import type { LinkProps } from "@tanstack/react-router";
import { PlayIcon } from "lucide-react";
import { memo, useCallback, useId, useRef, useState } from "react";
import type { ReactNode } from "react";

import { Spinner } from "@/components/ui/spinner";
import { mixSongs } from "@/lib/mix";
import type { Track } from "@/lib/models";
import { useMusic } from "@/lib/platform";

import { Artwork } from "./artwork";
import { SectionHeader, usePlayTracks } from "./cards";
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

/** A phone shelf's row of tiles, which scrolls sideways inside the page's gutters. */
export const PHONE_RAIL =
  "flex snap-x gap-3 overflow-x-auto scroll-px-5 px-5 [scrollbar-width:none]";

/** How many songs a song shelf shows; a row still plays the whole shelf from its song. */
const SHELF_SONGS = 5;

/**
 * A titled Home shelf, a region named by its title, laid out for the desktop or, with `phone`, in
 * the phone layout's gutters.
 */
export function Shelf({
  title,
  to,
  phone = false,
  children,
}: {
  readonly title: string;
  /** The page with all of it, which the title's "See all" link (a chevron on phones) opens. */
  readonly to?: LinkProps["to"];
  readonly phone?: boolean;
  readonly children: ReactNode;
}) {
  const id = useId();

  return (
    <section aria-labelledby={id} className={cn("flex flex-col", phone ? "gap-3" : "gap-4")}>
      <SectionHeader id={id} title={title} to={to} className={phone ? "px-5" : ""} />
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
  phone = false,
}: {
  readonly title: string;
  readonly songs: ReadonlyArray<Track>;
  readonly phone?: boolean;
}) {
  return (
    <Shelf title={title} phone={phone}>
      <div className={phone ? "px-5" : undefined}>
        <TrackList
          tracks={songs}
          rows={SHELF_SONGS}
          variant="list"
          format={false}
          header={false}
          label={title}
          rowActions={householdRows}
        />
      </div>
    </Shelf>
  );
}

/** Which mix is reading its songs, and the activation that plays a mix. */
interface MixPlayer {
  /** The `mixId` of the mix whose songs are on their way, or null. */
  readonly reading: string | null;
  /** Stable. Does nothing while another mix reads. */
  readonly playMix: (mix: Mix) => void;
}

/**
 * Plays a mix: reads its songs for today on this device and plays them in the order they came,
 * shuffle off. The read starts in the tap, which primes the player before any await, as every play
 * button does (`usePlayTracks`). A failed read, or a mix with no songs, shows as a failed play does.
 */
const useMixPlayer = (): MixPlayer => {
  const music = useMusic();
  const play = usePlayTracks();
  const [reading, setReading] = useState<string | null>(null);
  // Two activations can land before the render that marks the first, so the guard can't be state.
  const busy = useRef(false);

  const playMix = useCallback(
    (mix: Mix) => {
      if (busy.current) return;

      busy.current = true;
      setReading(mixId(mix));

      void play(mixSongs(music.library.mix, mix, Date.now()), { shuffle: false }).finally(() => {
        busy.current = false;
        setReading(null);
      });
    },
    [music, play],
  );

  return { reading, playMix };
};

/** One mix: its art and title, which play it; a spinner on the art while its songs load. */
const MixTile = memo(function MixTile({
  mix,
  reading,
  phone,
  onPlay,
}: {
  readonly mix: Mix;
  readonly reading: boolean;
  readonly phone: boolean;
  readonly onPlay: (mix: Mix) => void;
}) {
  return (
    <button
      type="button"
      aria-label={`Play ${mix.title}`}
      aria-busy={reading ? true : undefined}
      onClick={() => onPlay(mix)}
      className={cn(
        "group/mix flex min-w-0 flex-col text-left outline-none",
        phone ? "w-42.5 shrink-0 snap-start gap-1.5" : "gap-2.5",
      )}
    >
      <Artwork
        url={mix.artUrl}
        seed={mixId(mix)}
        className={cn(
          phone ? "size-42.5 rounded-phone-art" : "aspect-square w-full rounded-md",
          "group-focus-visible/mix:ring-2 group-focus-visible/mix:ring-ring/50",
        )}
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
      <span
        className={cn(
          "truncate font-sans text-text",
          phone ? "text-sm/sm" : "text-base/sm font-medium",
        )}
      >
        {mix.title}
      </span>
    </button>
  );
});

/** Made for you: a tile for each mix, which plays it. */
export function MixShelf({
  mixes,
  phone = false,
}: {
  readonly mixes: ReadonlyArray<Mix>;
  readonly phone?: boolean;
}) {
  const { reading, playMix } = useMixPlayer();

  return (
    <Shelf title={SHELF_TITLES.mixes} phone={phone}>
      <div className={phone ? PHONE_RAIL : "grid grid-cols-3 gap-5 xl:grid-cols-6"}>
        {mixes.map((mix) => (
          <MixTile
            key={mixId(mix)}
            mix={mix}
            reading={reading === mixId(mix)}
            phone={phone}
            onPlay={playMix}
          />
        ))}
      </div>
    </Shelf>
  );
}
