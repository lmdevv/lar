import { resolveArtistHero } from "@lar-media/contracts/artist-artwork";
import { sizedArtworkUrl } from "@lar-media/contracts/artwork";
import { mixId } from "@lar-media/player/home-shelves";
import { useLoadableArtist } from "@lar-media/sdk/react";
import { BlendIcon, PlayIcon } from "lucide-react";
import { useState } from "react";

import { ArtistArtworkDialog } from "@/components/library/artist-artwork-dialog";
import { CollectionMenu } from "@/components/playlists/collection-menu";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { bandTint } from "@/lib/art";
import { artSrc, smallestArtSrc } from "@/lib/art-src";
import { HOTKEYS } from "@/lib/hotkeys";
import { artistMix } from "@/lib/mix";
import type { ArtistCard, Track } from "@/lib/models";
import { useSampledColor } from "@/lib/use-art-colors";
import { useSidebarInline } from "@/lib/use-media";
import { useMixPlayer } from "@/lib/use-mix-player";
import { useOpenedOnce } from "@/lib/use-opened-once";
import { cn } from "@/lib/utils";

/** A copy that stays sharp across a wide header, far smaller than an uploaded original can be. */
const PHOTO_SIZE = 1280;

/** A copy that stays sharp in the band's circle on a 2x screen. */
const CIRCLE_SIZE = 480;

/** Fades in over the 6rem above the name, then keeps each of its lines at 3:1 over a white cover. */
const SHADE =
  "linear-gradient(transparent, rgb(0 0 0 / 15%) 3rem, rgb(0 0 0 / 45%) 6rem, rgb(0 0 0 / 62%))";

const FADE =
  "linear-gradient(black 52%, rgb(0 0 0 / 86%) 62%, rgb(0 0 0 / 50%) 76%, rgb(0 0 0 / 16%) 90%, transparent)";

const bandBackground = (color: string): string =>
  `linear-gradient(color-mix(in oklab, ${color} 94%, white), color-mix(in oklab, ${color} var(--artist-band-share, 100%), var(--color-bg)))`;

/**
 * An artist page's header, over the one picture `resolveArtistHero` picks. From `md` up, a banner or
 * album cover fills it, and a portrait sits whole in a circle on a band of its own color. A narrower
 * page prefers the portrait and fades its picture into the page.
 */
export function ArtistHeader({
  artist,
  topTracks,
  onPlay,
  canManageArtwork,
}: {
  readonly artist: ArtistCard;
  readonly topTracks: ReadonlyArray<Track>;
  readonly onPlay: () => void;
  readonly canManageArtwork: boolean;
}) {
  const [loadable, markFailed] = useLoadableArtist(artist);
  const [managing, setManaging] = useState(false);
  const manageMounted = useOpenedOnce(managing);
  const wide = useSidebarInline();
  const hero = resolveArtistHero(loadable, wide ? "banner" : "portrait");
  const pictured = hero.kind !== "none";
  const overArt = wide && pictured;
  const band = wide && hero.kind === "portrait";
  const sampled = useSampledColor(band ? smallestArtSrc(hero.url) : null);
  const { reading, playMix } = useMixPlayer();
  const mix = artistMix(artist);
  const mixLoading = reading === mixId(mix);

  const controlTone = overArt
    ? "border-dark-text/40 text-dark-text hover:bg-dark-text/15 data-popup-open:bg-dark-text/15 focus-visible:ring-dark-text/60"
    : pictured
      ? "bg-bg"
      : "";

  const photo = (className: string) =>
    pictured ? (
      <img
        key={hero.url}
        src={sizedArtworkUrl(artSrc(hero.url), band ? CIRCLE_SIZE : PHOTO_SIZE)}
        alt=""
        className={cn("object-cover", className)}
        style={wide ? undefined : { maskImage: FADE }}
        onError={() => markFailed(hero.url)}
      />
    ) : null;

  return (
    <div className="@container shrink-0">
      <header
        data-artist-hero-kind={hero.kind}
        className={cn(
          "relative flex flex-col justify-end",
          !pictured && "min-h-24 pt-8 pb-3 md:min-h-37.5",
          overArt && !band && "h-85 overflow-hidden bg-dark-hero-start lg:h-100 2xl:h-140",
          band &&
            "min-h-75 gap-5 pt-10 pb-9 md:px-10 lg:px-12 @2xl:flex-row @2xl:items-end @2xl:justify-start @2xl:gap-7",
        )}
        style={
          band
            ? {
                backgroundImage: bandBackground(
                  sampled === null ? "var(--color-dark-hero-start)" : bandTint(sampled),
                ),
              }
            : undefined
        }
      >
        {band
          ? photo("size-36 shrink-0 rounded-full object-[50%_20%] shadow-art-preview @3xl:size-53")
          : wide
            ? photo("absolute inset-0 size-full object-[50%_35%]")
            : photo(
                cn(
                  "-mb-10 aspect-square max-h-120 w-full",
                  hero.kind === "portrait" && "object-[50%_20%]",
                ),
              )}

        <div
          className={cn(
            "relative flex min-w-0 flex-wrap items-center gap-3.5 md:gap-4 @md:flex-nowrap",
            band ? "@2xl:grow @2xl:pb-5" : "px-6 md:px-10 lg:px-12",
            overArt && !band && "pt-24 pb-6",
          )}
          style={overArt && !band ? { backgroundImage: SHADE } : undefined}
        >
          <Tooltip label="Play" shortcut={HOTKEYS["collection.play"].defaultHotkey}>
            <button
              type="button"
              aria-label={`Play ${artist.name}`}
              disabled={topTracks.length === 0}
              onClick={onPlay}
              className={cn(
                "flex size-13 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent outline-none hover:scale-105 focus-visible:ring-2 disabled:opacity-disabled",
                overArt ? "focus-visible:ring-dark-text/60" : "focus-visible:ring-ring/50",
              )}
            >
              <PlayIcon className="size-5 translate-x-px" fill="currentColor" strokeWidth={0} />
            </button>
          </Tooltip>
          {/* A narrow header gives the name a row above the controls, which leave too little room
              beside them. Two lines at most, each as tall as the font's ascent and descent, so a long
              name stays inside the header and the clamp never cuts a descender. */}
          <h1
            className={cn(
              "order-first line-clamp-2 min-w-0 basis-full font-sans text-xl leading-9 font-heavy tracking-display wrap-break-word @md:order-none @md:grow @md:basis-0 @4xl:text-display @4xl:leading-19.5",
              band ? "@3xl:text-2xl @3xl:leading-12.25" : "@lg:text-2xl @lg:leading-12.25",
              overArt ? "text-dark-text" : "text-text",
            )}
          >
            {artist.name}
          </h1>
          <Tooltip label="Play mix">
            <Button
              variant="icon-outline"
              size="icon-lg"
              aria-label={`Play ${mix.title}`}
              pending={mixLoading}
              disabled={topTracks.length === 0 || (reading !== null && !mixLoading)}
              onClick={() => playMix(mix)}
              className={controlTone}
            >
              {mixLoading ? <Spinner /> : <BlendIcon aria-hidden />}
            </Button>
          </Tooltip>
          <CollectionMenu
            tracks={topTracks}
            label={artist.name}
            link={{ kind: "artist", id: artist.id }}
            mix={mix}
            extra={
              canManageArtwork ? (
                <DropdownMenuItem onClick={() => setManaging(true)}>
                  Manage artwork…
                </DropdownMenuItem>
              ) : undefined
            }
            className={controlTone}
          />
        </div>
      </header>
      {manageMounted ? (
        <ArtistArtworkDialog artist={artist} open={managing} onOpenChange={setManaging} />
      ) : null}
    </div>
  );
}
