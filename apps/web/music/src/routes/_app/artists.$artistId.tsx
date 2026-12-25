import { usePlayer } from "@lar-media/player/react";
import { Button } from "@/components/ui/button";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { Tooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { creditsOf } from "@lar-media/contracts/artist-credits";
import { resolveArtistHero } from "@lar-media/contracts/artist-artwork";
import type { ArtistAvatarInput, ArtistHero } from "@lar-media/contracts/artist-artwork";
import { sizedArtworkUrl } from "@lar-media/contracts/artwork";
import { useLoadableArtist } from "@lar-media/sdk/react";
import { preloadFirstPage, usePages } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { Link, createFileRoute } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { PlayIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { ArtistArtworkDialog } from "@/components/library/artist-artwork-dialog";
import { ArtistAvatar } from "@/components/library/artist-avatar";
import { ArtistCredits } from "@/components/library/artist-credits";
import { Artwork, PlayingBars } from "@/components/library/artwork";
import { AlbumCard, SectionHeader, usePlayArtist, usePlayTracks } from "@/components/library/cards";
import { useCollectionKeys } from "@/components/library/collection-keys";
import { LikeButton } from "@/components/library/like-button";
import { ListTail } from "@/components/library/paged";
import { AlbumContextMenu, CollectionMenu } from "@/components/playlists/collection-menu";
import { TrackMenu } from "@/components/playlists/track-menu";
import { DetailError } from "@/components/route-error";
import type { MissingCopy } from "@/components/route-error";
import { placeholderColors } from "@/lib/art";
import { artSrc } from "@/lib/art-src";
import { formatDuration, plural } from "@/lib/format";
import { HOTKEYS } from "@/lib/hotkeys";
import { asArtistId } from "@/lib/models";
import type { ArtistCard, ArtistId, Track } from "@/lib/models";
import { PAGE_ROWS, preloadAllRows, useAllRows } from "@/lib/pages";
import { can } from "@/lib/permissions";
import { useMe, useMusic, useRead } from "@/lib/platform";
import { useOpenedOnce } from "@/lib/use-opened-once";

const MISSING: MissingCopy = {
  title: "This artist isn't in your library anymore",
  description:
    "A rescan may have removed their songs, their folder was removed from Lar Music, they're in a library that isn't shared with you, or the link is wrong.",
  back: { to: "/artists", label: "Back to artists" },
};

/**
 * The arguments of each page of an artist's albums, or of the songs crediting them, shared by the
 * loader and the page.
 */
const pagesOf = (artistId: ArtistId) => (paginationOpts: PageOpts) => ({
  artistId,
  paginationOpts,
});

export const Route = createFileRoute("/_app/artists/$artistId")({
  params: {
    parse: (params) => ({ artistId: asArtistId(params.artistId) }),
    stringify: (params) => ({ artistId: params.artistId }),
  },
  loader: async ({ context: { platform }, params: { artistId } }) => {
    // The songs list opens on the top songs, which the artist read brings, until its pages arrive.
    void preloadFirstPage(platform.music.artists.tracks, pagesOf(artistId), PAGE_ROWS);
    await Promise.all([
      platform.music.artists.get.preload({ artistId }),
      preloadAllRows(platform.music.artists.albums, pagesOf(artistId)),
    ]);
  },
  pendingComponent: ArtistSkeleton,
  component: ArtistPage,
  errorComponent: ArtistError,
});

/** The top songs an artist page shows, as the core caps them, and the songs it lists at first. */
const TOP_SONGS = 10;

function ArtistSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-8 pb-12">
      <Skeleton className="h-65 w-full shrink-0 rounded-none md:h-75" />
      <div className="flex flex-col gap-12 px-6 md:px-10 lg:flex-row lg:px-12">
        <div className="flex w-full shrink-0 flex-col gap-3.5 lg:w-sidebar">
          <SkeletonLine className="font-sans text-lg/lg" bar="h-4 w-36" />
          <Skeleton className="aspect-square w-full max-w-sidebar rounded-md" />
          <div className="flex flex-col gap-0.5">
            <SkeletonLine className="font-sans text-base/sm" bar="h-2.5 w-32" />
            <SkeletonLine className="font-sans text-sm/xs" bar="h-2.5 w-20" />
          </div>
        </div>
        <div className="flex min-w-0 grow flex-col gap-1.5">
          <SkeletonLine className="pb-2 font-sans text-lg/lg" bar="h-4 w-28" />
          {Array.from({ length: TOP_SONGS }, (_, index) => (
            <div key={index} className="flex h-13 shrink-0 items-center gap-3 px-2">
              <Skeleton className="size-row shrink-0 rounded-xs" />
              <div className="flex min-w-0 grow flex-col gap-px">
                <SkeletonLine className="font-sans text-base/sm" bar="h-2.5 w-45 max-w-full" />
                <SkeletonLine className="font-sans text-sm/xs" bar="h-2.5 w-27.5" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ArtistPage() {
  const { artistId } = Route.useParams();
  const music = useMusic();
  const me = useMe();
  const detail = useRead(music.artists.get, { artistId });
  const albums = useAllRows(music.artists.albums, pagesOf(artistId));
  const play = usePlayTracks();
  const playArtist = usePlayArtist();
  const topTracks = detail?.topTracks ?? [];

  useCollectionKeys(
    topTracks.length === 0
      ? null
      : (shuffle) => void (shuffle ? playArtist(artistId, true) : play(topTracks)),
  );

  // The core drops a request whose lookup already ran, so one per visit is enough.
  const wantsArtwork =
    me !== undefined &&
    me.role !== "guest" &&
    detail !== undefined &&
    ((detail.artist.portraitUrl ?? null) === null || (detail.artist.coverUrl ?? null) === null);

  useEffect(() => {
    if (wantsArtwork) void music.artists.requestArtwork({ artistId }).catch(() => undefined);
  }, [artistId, music, wantsArtwork]);

  if (detail === undefined || albums === undefined) return <ArtistSkeleton />;

  const { artist } = detail;
  const latest = albums.toSorted((left, right) => (right.year ?? 0) - (left.year ?? 0))[0];

  // An artist without a song count of their own counts their albums' songs.
  const songCount =
    artist.trackCount ?? albums.reduce((total, album) => total + album.trackCount, 0);

  const facts = [
    "Artist",
    albums.length === 0 ? null : plural(albums.length, "album"),
    `${plural(songCount, "song")} in your library`,
  ]
    .filter((fact) => fact !== null)
    .join(" · ");

  return (
    <div className="flex flex-col gap-8 pb-12">
      <ArtistHeroHeader
        key={artist.id}
        artist={artist}
        facts={facts}
        topTracks={topTracks}
        onPlay={() => void play(topTracks)}
        canManageArtwork={me !== undefined && can(me.role, "admin")}
      />

      <div className="flex flex-col gap-12 px-6 md:px-10 lg:flex-row lg:px-12">
        {latest === undefined ? null : (
          <section className="flex w-full shrink-0 flex-col gap-3.5 lg:w-sidebar">
            <h2 className="font-sans text-lg/lg font-semibold tracking-tight text-text">
              Latest in library
            </h2>
            <AlbumContextMenu album={latest}>
              <Link
                to="/albums/$albumId"
                params={{ albumId: latest.id }}
                className="flex flex-col gap-3.5"
              >
                <Artwork
                  url={latest.artUrl}
                  seed={latest.id}
                  className="aspect-square w-full max-w-sidebar rounded-md"
                />
                <span className="flex flex-col gap-0.5">
                  <span className="font-sans text-base/sm font-medium text-text">
                    {latest.title}
                  </span>
                  <span className="font-sans text-sm/xs text-text-muted">
                    {[latest.year, plural(latest.trackCount, "song")]
                      .filter((part) => part !== null)
                      .join(" · ")}
                  </span>
                </span>
              </Link>
            </AlbumContextMenu>
          </section>
        )}
        <ArtistSongs artistId={artist.id} topTracks={topTracks} />
      </div>

      {albums.length > 1 ? (
        <section className="flex flex-col gap-4 px-5 md:px-10 lg:px-12">
          <SectionHeader title="Albums" />
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:gap-5 xl:grid-cols-6">
            {albums.map((album) => (
              <AlbumCard
                key={album.id}
                album={album}
                subtitle={
                  album.year === null ? plural(album.trackCount, "song") : String(album.year)
                }
              />
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

/** `tracks` without a later row of a song already listed, as two pages may both hold one. */
const distinctSongs = (tracks: ReadonlyArray<Track>): ReadonlyArray<Track> => {
  const seen = new Set<Track["id"]>();

  return tracks.filter((track) => {
    if (seen.has(track.id)) return false;

    seen.add(track.id);

    return true;
  });
};

/**
 * Every song crediting the artist, by title: their own and the ones they feature on, each once.
 * It lists the first `TOP_SONGS` until "Show all songs", then pages the rest in as the end
 * scrolls near. Until the first page arrives it lists the top songs, which are the same first
 * songs by title.
 */
function ArtistSongs({
  artistId,
  topTracks,
}: {
  readonly artistId: ArtistId;
  readonly topTracks: ReadonlyArray<Track>;
}) {
  const music = useMusic();
  const paged = usePages(music.artists.tracks, pagesOf(artistId), PAGE_ROWS);
  const play = usePlayTracks();
  const [all, setAll] = useState(false);
  const headingId = useId();
  const next = paged.status === "ready" ? paged.next : null;
  const songs = paged.status === "ready" ? distinctSongs(paged.rows) : topTracks;
  const short = !all && songs.length < TOP_SONGS && next?.kind === "more" ? next.load : null;

  // A page can end before the first songs do, where the artist's linked songs end: load on.
  useEffect(() => short?.(), [short]);

  if (paged.status === "failed") throw new Error(paged.message);

  const shown = all ? songs : songs.slice(0, TOP_SONGS);
  const more = songs.length > TOP_SONGS || (songs.length === TOP_SONGS && next?.kind === "more");

  return (
    <section aria-labelledby={headingId} className="flex min-w-0 grow flex-col gap-1.5">
      <h2
        id={headingId}
        className="pb-2 font-sans text-lg/lg font-semibold tracking-tight text-text"
      >
        Songs
      </h2>
      {shown.map((track, index) => (
        <SongRow
          key={track.id}
          track={track}
          artistId={artistId}
          onPlay={() => void play(songs, { index })}
        />
      ))}
      {all && paged.status === "ready" ? (
        <ListTail
          paged={paged}
          skeleton={<SkeletonLine className="h-13 px-2 font-sans text-base/sm" bar="h-2.5 w-45" />}
        />
      ) : null}
      {more && !all ? (
        <div className="pt-2">
          <Button variant="secondary" size="sm" onClick={() => setAll(true)}>
            Show all songs
          </Button>
        </div>
      ) : null}
    </section>
  );
}

/**
 * One of the artist's songs: its album, and the song's artists first when it credits anyone else,
 * as a song they feature on does.
 */
function SongRow({
  track,
  artistId,
  onPlay,
}: {
  readonly track: Track;
  readonly artistId: ArtistId;
  readonly onPlay: () => void;
}) {
  const player = usePlayer();
  const current = player.track?.id === track.id;
  const shared = creditsOf(track).some((credit) => credit.artistId !== artistId);

  return (
    <TrackMenu track={track}>
      <div
        className="group/row relative flex h-13 shrink-0 items-center gap-3 rounded-sm px-2 hover:bg-surface has-[[data-popup-open]]:bg-surface data-popup-open:bg-surface"
        onDoubleClick={onPlay}
      >
        <Artwork url={track.artUrl} seed={track.albumId} className="size-row rounded-xs">
          {current ? (
            <span className="absolute inset-0 flex items-end justify-center pb-2.5">
              <PlayingBars />
            </span>
          ) : (
            <button
              type="button"
              aria-label={`Play ${track.title}`}
              onClick={onPlay}
              className="absolute inset-0 flex items-center justify-center bg-dark-canvas/30 text-dark-text outline-none pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/50 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100"
            >
              <PlayIcon className="size-4" fill="currentColor" strokeWidth={0} />
            </button>
          )}
        </Artwork>
        <span className="flex min-w-0 grow flex-col gap-px">
          <span
            className={cn("truncate font-sans text-base/sm text-text", current && "font-semibold")}
          >
            {track.title}
          </span>
          <span className="truncate font-sans text-sm/xs text-text-muted">
            {shared ? (
              <>
                <ArtistCredits item={track} links />
                {" · "}
              </>
            ) : null}
            {track.album}
          </span>
        </span>
        <LikeButton
          track={track}
          className={cn(
            "relative hidden size-9 opacity-0 group-hover/row:opacity-100 sm:flex pointer-coarse:opacity-100",
            track.liked && "opacity-100",
          )}
          iconClassName="size-4.5"
        />
        <span className="hidden w-12 shrink-0 text-right font-mono text-sm/xs text-text-muted sm:block">
          {formatDuration(track.durationMs)}
        </span>
        <TrackMenu
          track={track}
          className="relative opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 data-popup-open:opacity-100 pointer-coarse:opacity-100"
        />
      </div>
    </TrackMenu>
  );
}

function ArtistError(props: ErrorComponentProps) {
  return <DetailError {...props} copy={MISSING} />;
}

const BANNER_SCRIM =
  "linear-gradient(in oklab 180deg, color-mix(in oklab, var(--color-dark-canvas) 28%, transparent) 0%, transparent 28%, color-mix(in oklab, var(--color-dark-canvas) 35%, transparent) 58%, color-mix(in oklab, var(--color-dark-hero-scrim) 88%, transparent) 100%)";

const AMBIENT_SCRIM =
  "linear-gradient(in oklab 180deg, color-mix(in oklab, var(--color-dark-canvas) 22%, transparent) 0%, color-mix(in oklab, var(--color-dark-hero-scrim) 52%, transparent) 60%, color-mix(in oklab, var(--color-dark-hero-scrim) 85%, transparent) 100%)";

const HERO_HEIGHT: Readonly<Record<ArtistHero["kind"], string>> = {
  banner: "h-70 md:h-85 lg:h-96",
  portrait: "h-80 md:h-75 lg:h-80",
  album: "h-65 md:h-75",
  monogram: "h-65 md:h-75",
};

const HERO_IMAGE: Readonly<Record<Exclude<ArtistHero["kind"], "monogram">, string>> = {
  banner: "object-center",
  portrait: "object-[50%_20%] md:scale-110 md:opacity-55 md:blur-3xl md:saturate-150",
  album: "scale-110 object-center opacity-50 blur-3xl saturate-140",
};

/** A copy a full-width hero still draws well from, and the avatar's copy, for a blurred one. */
const SHARP_COPY = 1280;

const BLURRED_COPY = 480;

function HeroScrim({
  image,
  className,
}: {
  readonly image: string;
  readonly className?: string | undefined;
}) {
  return (
    <div
      aria-hidden
      className={cn("pointer-events-none absolute inset-0", className)}
      style={{ backgroundImage: image }}
    />
  );
}

/** The hero's image under its scrim. A portrait fills a phone's hero and blurs into a wider one's. */
function ArtistHeroBackdrop({
  hero,
  onFailed,
}: {
  readonly hero: ArtistHero;
  readonly onFailed: (url: string) => void;
}) {
  if (hero.kind === "monogram") return null;

  const portrait = hero.kind === "portrait";
  const src = artSrc(hero.url);
  const blurred = sizedArtworkUrl(src, BLURRED_COPY);

  return (
    <>
      <picture key={hero.url}>
        {portrait ? <source media="(width >= 48rem)" srcSet={blurred} /> : null}
        <img
          src={hero.kind === "album" ? blurred : sizedArtworkUrl(src, SHARP_COPY)}
          alt=""
          className={cn("absolute inset-0 size-full object-cover", HERO_IMAGE[hero.kind])}
          onError={() => onFailed(hero.url)}
        />
      </picture>
      {hero.kind === "album" ? null : (
        <HeroScrim image={BANNER_SCRIM} className={portrait ? "md:hidden" : undefined} />
      )}
      {hero.kind === "banner" ? null : (
        <HeroScrim image={AMBIENT_SCRIM} className={portrait ? "hidden md:block" : undefined} />
      )}
    </>
  );
}

function ArtistHeroAvatar({
  artist,
  hero,
}: {
  readonly artist: ArtistAvatarInput;
  readonly hero: ArtistHero;
}) {
  switch (hero.kind) {
    case "banner":
      return hero.portraitUrl === null ? null : (
        <ArtistAvatar
          artist={artist}
          size="sm"
          className="hidden size-16 ring-2 ring-dark-text/20 shadow-lg sm:flex md:size-20"
        />
      );
    case "portrait":
      return (
        <ArtistAvatar
          artist={artist}
          size="xl"
          className="hidden size-28 ring-1 ring-dark-text/15 shadow-2xl md:flex md:size-36 lg:size-40"
        />
      );
    case "album":
    case "monogram":
      return (
        <ArtistAvatar
          artist={artist}
          size="xl"
          className="size-24 ring-1 ring-dark-text/15 shadow-2xl sm:size-28 md:size-36 lg:size-40"
        />
      );
    default:
      return null;
  }
}

/**
 * Four-state artist detail header driven by `resolveArtistHero`:
 * 1. Dedicated widescreen banner with multi-stop editorial scrim and optional portrait badge.
 * 2. Dedicated portrait with mobile full-bleed upper-center crop and desktop blurred ambient wash
 *    beside a crisp circular portrait.
 * 3. Album fallback with blurred ambient color wash beside a circular album avatar.
 * 4. Deterministic two-stop monogram gradient beside a circular monogram avatar.
 *
 * An image that fails to load leaves the artist, so the header steps down to the next state.
 */
function ArtistHeroHeader({
  artist,
  facts,
  topTracks,
  onPlay,
  canManageArtwork,
}: {
  readonly artist: ArtistCard;
  readonly facts: string;
  readonly topTracks: ReadonlyArray<Track>;
  readonly onPlay: () => void;
  readonly canManageArtwork: boolean;
}) {
  const [loadable, markFailed] = useLoadableArtist(artist);
  const [managing, setManaging] = useState(false);
  const manageMounted = useOpenedOnce(managing);
  const hero = resolveArtistHero(loadable);
  const [lightStop, deepStop] = placeholderColors(artist.id);

  const backgroundImage =
    hero.kind === "monogram"
      ? `linear-gradient(in oklab 180deg, transparent 25%, color-mix(in oklab, var(--color-dark-hero-scrim) 68%, transparent) 100%), linear-gradient(in oklab 135deg, ${lightStop} 0%, ${deepStop} 65%, var(--color-dark-hero-end) 100%)`
      : `linear-gradient(in oklab 135deg, var(--color-dark-hero-start) 0%, var(--color-dark-hero-end) 65%, ${deepStop} 100%)`;

  return (
    <header
      data-artist-hero-kind={hero.kind}
      className={cn(
        "relative flex shrink-0 flex-col justify-end overflow-hidden px-6 pb-7 md:px-10 lg:px-12",
        HERO_HEIGHT[hero.kind],
      )}
      style={{ backgroundImage }}
    >
      <ArtistHeroBackdrop hero={hero} onFailed={markFailed} />

      <div className="relative flex items-end gap-5 md:gap-6">
        <ArtistHeroAvatar artist={loadable} hero={hero} />

        <div className="flex min-w-0 grow flex-col gap-3">
          <span className="font-mono text-xs/xs tracking-mono text-dark-text/75 uppercase">
            {facts}
          </span>
          <div className="flex items-center gap-4">
            <Tooltip label="Play" shortcut={HOTKEYS["collection.play"].defaultHotkey}>
              <button
                type="button"
                aria-label={`Play ${artist.name}`}
                disabled={topTracks.length === 0}
                onClick={onPlay}
                className="flex size-13 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent outline-none hover:scale-105 focus-visible:ring-2 focus-visible:ring-dark-text/60"
              >
                <PlayIcon className="size-5 translate-x-px" fill="currentColor" strokeWidth={0} />
              </button>
            </Tooltip>
            {/* Two lines at most, each as tall as the font's ascent and descent, so a long name
                stays inside the hero and the clamp never cuts a descender. */}
            <h1 className="line-clamp-2 min-w-0 grow font-sans text-xl leading-9 font-heavy tracking-display text-dark-text md:text-2xl md:leading-12.25 xl:text-display xl:leading-19.5">
              {artist.name}
            </h1>
            <CollectionMenu
              tracks={topTracks}
              label={artist.name}
              link={{ kind: "artist", id: artist.id }}
              extra={
                canManageArtwork ? (
                  <DropdownMenuItem onClick={() => setManaging(true)}>
                    Manage artwork…
                  </DropdownMenuItem>
                ) : undefined
              }
              className="border-dark-text/40 text-dark-text hover:bg-dark-text/15 data-popup-open:bg-dark-text/15"
            />
          </div>
        </div>
      </div>
      {manageMounted ? (
        <ArtistArtworkDialog artist={artist} open={managing} onOpenChange={setManaging} />
      ) : null}
    </header>
  );
}
