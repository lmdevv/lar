import { preloadFirstPage } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { Link, createFileRoute } from "@tanstack/react-router";
import { memo } from "react";
import type { ReactNode } from "react";

import { PageHeader } from "@/components/library/cards";
import { GenreCube } from "@/components/library/genre-cube";
import { Paged } from "@/components/library/paged";
import { Skeleton } from "@/components/ui/skeleton";
import type { GenreCard } from "@/lib/models";
import { useMusic } from "@/lib/platform";
import { KeptPages, useKeptPages } from "@/lib/use-kept-pages";

const PAGE_SIZE = 48;

/** The arguments of each page of genres, shared by the loader and the page. */
const genresPage = (paginationOpts: PageOpts) => ({ paginationOpts });

const kept = new KeptPages<ReturnType<typeof genresPage>, GenreCard>();

export const Route = createFileRoute("/_app/genres/")({
  loader: async ({ context: { platform } }) => {
    await preloadFirstPage(platform.music.genres.list, genresPage, PAGE_SIZE);
  },
  pendingComponent: GenresSkeleton,
  component: GenresPage,
});

const skeleton = Array.from({ length: 12 }, (_, index) => (
  <div key={`skeleton-${index}`} className="flex flex-col gap-3">
    <span className="relative block aspect-square w-full">
      <Skeleton className="absolute inset-0 rounded-none [clip-path:polygon(50%_0,93.3%_25%,93.3%_75%,50%_100%,6.7%_75%,6.7%_25%)]" />
    </span>
    <Skeleton className="h-4 w-[60%]" />
  </div>
));

function GenresFrame({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-7 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PageHeader title="Genres" />
      <div className="grid grid-cols-2 gap-x-4 gap-y-8 sm:grid-cols-3 md:grid-cols-4 md:gap-x-8 md:gap-y-10 xl:grid-cols-6">
        {children}
      </div>
    </div>
  );
}

function GenresSkeleton() {
  return <GenresFrame>{skeleton}</GenresFrame>;
}

/** A genre's cube, which lifts under the pointer, and its name, which stays put. */
const GenreTile = memo(function GenreTile({ genre }: { readonly genre: GenreCard }) {
  return (
    <Link
      to="/genres/$genre"
      params={{ genre: genre.name }}
      className="group/genre flex min-w-0 flex-col gap-3 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-4 focus-visible:ring-offset-bg"
    >
      <span className="transition-transform duration-200 ease-out group-active/genre:translate-y-0 motion-safe:group-hover/genre:-translate-y-1.5">
        <GenreCube name={genre.name} covers={genre.artUrls} />
      </span>
      <span className="line-clamp-2 font-sans text-lg/lg font-heavy tracking-tight wrap-break-word text-text">
        <bdi>{genre.name}</bdi>
      </span>
    </Link>
  );
});

function GenresPage() {
  const music = useMusic();
  const paged = useKeptPages(kept, music.genres.list, genresPage, PAGE_SIZE);

  return (
    <GenresFrame>
      <Paged
        paged={paged}
        skeleton={skeleton}
        empty={
          <p className="col-span-full font-sans text-md/md text-text-muted">
            No genres yet. They come from your songs&apos; tags.
          </p>
        }
        renderItem={(genre) => <GenreTile key={genre.name} genre={genre} />}
      />
    </GenresFrame>
  );
}
