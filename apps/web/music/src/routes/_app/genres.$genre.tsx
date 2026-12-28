import { mixId } from "@lar-media/player/home-shelves";
import type { Mix } from "@lar-media/player/home-shelves";
import { preloadFirstPage } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { PlayIcon } from "lucide-react";

import { AlbumCard } from "@/components/library/cards";
import { useCollectionKeys } from "@/components/library/collection-keys";
import { GenreCube } from "@/components/library/genre-cube";
import { Paged } from "@/components/library/paged";
import { DetailError } from "@/components/route-error";
import type { MissingCopy } from "@/components/route-error";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip } from "@/components/ui/tooltip";
import { bandTint, placeholderColors } from "@/lib/art";
import { smallestArtSrc } from "@/lib/art-src";
import { plural } from "@/lib/format";
import { genreOfPath, genrePath } from "@/lib/genre-path";
import { HOTKEYS } from "@/lib/hotkeys";
import type { AlbumCard as Album, GenreCard } from "@/lib/models";
import { useMusic, useRead } from "@/lib/platform";
import { useSampledColor } from "@/lib/use-art-colors";
import { KeptPages, useKeptPages } from "@/lib/use-kept-pages";
import { useMixPlayer } from "@/lib/use-mix-player";
import { cn } from "@/lib/utils";

const MISSING: MissingCopy = {
  title: "This genre isn't in your library",
  description:
    "Its songs may have been removed or tagged differently, they're in a library that isn't shared with you, or the link is wrong.",
  back: { to: "/genres", label: "Back to genres" },
};

const PAGE_SIZE = 48;

/** The arguments of each page of a genre's albums, shared by the loader and the page. */
const albumsOf = (genre: string) => (paginationOpts: PageOpts) => ({ genre, paginationOpts });

const kept = new KeptPages<ReturnType<ReturnType<typeof albumsOf>>, Album>();

export const Route = createFileRoute("/_app/genres/$genre")({
  params: {
    parse: (params) => ({ genre: genreOfPath(params.genre) }),
    stringify: (params) => ({ genre: genrePath(params.genre) }),
  },
  loader: async ({ context: { platform }, params: { genre } }) => {
    void preloadFirstPage(platform.music.genres.albums, albumsOf(genre), PAGE_SIZE);
    await platform.music.genres.get.preload({ genre });
  },
  pendingComponent: GenreSkeleton,
  component: GenrePage,
  errorComponent: GenreError,
});

const albumsSkeleton = Array.from({ length: 12 }, (_, index) => (
  <div key={`skeleton-${index}`} className="flex flex-col gap-2.5">
    <Skeleton className="aspect-square w-full rounded-md" />
    <Skeleton className="h-2.5 w-[70%]" />
    <Skeleton className="h-2.5 w-[45%]" />
  </div>
));

const pageClassName =
  "relative isolate flex flex-col gap-8 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12";

const headerClassName = "flex flex-col items-start gap-5 sm:flex-row sm:items-center md:gap-10";

const cubeClassName = "w-40 shrink-0 max-sm:-ml-2.5 sm:w-52 lg:w-64";

const gridClassName =
  "grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4 md:gap-x-5 md:gap-y-7 xl:grid-cols-6";

function GenreSkeleton() {
  return (
    <div aria-hidden className={pageClassName}>
      <div className={headerClassName}>
        <span className={cubeClassName}>
          <Skeleton className="aspect-square w-full rounded-none [clip-path:polygon(50%_0,93.3%_25%,93.3%_75%,50%_100%,6.7%_75%,6.7%_25%)]" />
        </span>
        <div className="flex flex-col gap-5">
          <Skeleton className="h-12 w-60 max-w-full" />
          <Skeleton className="size-13 rounded-full" />
        </div>
      </div>
      <div className={gridClassName}>{albumsSkeleton}</div>
    </div>
  );
}

function GenrePage() {
  const { genre: named } = Route.useParams();
  const music = useMusic();
  const genre = useRead(music.genres.get, { genre: named });

  if (genre === undefined) return <GenreSkeleton />;

  return (
    <div className={pageClassName}>
      <GenreHeader genre={genre} />
      <GenreAlbums key={named} genre={named} />
    </div>
  );
}

/**
 * The genre's name, very large, on a color from its newest cover that fades into the page, with
 * its cube. Play starts today's mix of the genre, which the page's play key does too.
 */
function GenreHeader({ genre }: { readonly genre: GenreCard }) {
  const { reading, playMix } = useMixPlayer();
  const cover = genre.artUrls[0] ?? null;
  const sampled = useSampledColor(cover === null ? null : smallestArtSrc(cover));
  const color = cover === null ? placeholderColors(genre.name)[0] : sampled;

  const mix: Mix = {
    kind: "genre",
    key: genre.name,
    title: `${genre.name} mix`,
    artUrl: cover,
  };

  const pending = reading === mixId(mix);

  useCollectionKeys((shuffle) => {
    if (!shuffle) playMix(mix);
  });

  return (
    <header className={headerClassName}>
      <div
        aria-hidden
        className={cn(
          "absolute inset-x-0 top-0 -z-10 h-120 transition-opacity duration-500 motion-reduce:transition-none",
          color === null && "opacity-0",
        )}
        style={
          color === null
            ? undefined
            : {
                backgroundImage: `linear-gradient(in oklab, color-mix(in oklab, ${bandTint(color)} 50%, var(--color-bg)), var(--color-bg))`,
              }
        }
      />
      <div className={cubeClassName}>
        <GenreCube name={genre.name} covers={genre.artUrls} />
      </div>
      <div className="flex max-w-full min-w-0 flex-col items-start gap-5">
        <h1 className="line-clamp-3 max-w-full font-sans text-2xl leading-12.25 font-heavy tracking-display wrap-break-word text-text lg:text-display lg:leading-19.5">
          <bdi>{genre.name}</bdi>
        </h1>
        <div className="flex items-center gap-4">
          <Tooltip label="Play" shortcut={HOTKEYS["collection.play"].defaultHotkey}>
            <button
              type="button"
              aria-label={`Play ${mix.title}`}
              aria-busy={pending ? true : undefined}
              onClick={() => playMix(mix)}
              className="flex size-13 shrink-0 items-center justify-center rounded-full bg-accent text-on-accent outline-none hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {pending ? (
                <Spinner className="size-5" />
              ) : (
                <PlayIcon className="size-5 translate-x-px" fill="currentColor" strokeWidth={0} />
              )}
            </button>
          </Tooltip>
          <span className="font-sans text-md/base font-medium text-text">
            {plural(genre.albumCount, "album")}
          </span>
        </div>
      </div>
    </header>
  );
}

/** The genre's albums, newest first. Mount one per genre. */
function GenreAlbums({ genre }: { readonly genre: string }) {
  const music = useMusic();
  const paged = useKeptPages(kept, music.genres.albums, albumsOf(genre), PAGE_SIZE);

  return (
    <div className={gridClassName}>
      <Paged
        paged={paged}
        skeleton={albumsSkeleton}
        renderItem={(album) => <AlbumCard key={album.id} album={album} />}
      />
    </div>
  );
}

function GenreError(props: ErrorComponentProps) {
  return <DetailError {...props} copy={MISSING} />;
}
