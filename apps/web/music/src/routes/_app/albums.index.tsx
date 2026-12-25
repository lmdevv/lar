import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { AlbumCard, AlbumCardSkeleton, PageHeader } from "@/components/library/cards";
import { Paged } from "@/components/library/paged";
import { plural } from "@/lib/format";
import { preloadFirstPage, usePages } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { useMusic, useRead } from "@/lib/platform";

const PAGE_SIZE = 48;

/** The arguments of each page of albums, shared by the loader and the page. */
const albumsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

export const Route = createFileRoute("/_app/albums/")({
  loader: async ({ context: { platform } }) => {
    // The header's counts, started with the list so they arrive with it.
    void platform.music.library.home.preload({});
    await preloadFirstPage(platform.music.albums.list, albumsPage, PAGE_SIZE);
  },
  pendingComponent: AlbumsSkeleton,
  component: AlbumsPage,
});

const skeleton = Array.from({ length: 12 }, (_, index) => (
  <AlbumCardSkeleton key={`skeleton-${index}`} index={index} />
));

function AlbumsFrame({
  eyebrow,
  children,
}: {
  readonly eyebrow?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-7 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PageHeader eyebrow={eyebrow} reserveEyebrow title="Albums" />
      <div className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 md:grid-cols-4 md:gap-x-5 md:gap-y-7 xl:grid-cols-6">
        {children}
      </div>
    </div>
  );
}

function AlbumsSkeleton() {
  return <AlbumsFrame>{skeleton}</AlbumsFrame>;
}

function AlbumsPage() {
  const music = useMusic();
  const home = useRead(music.library.home, {});
  const paged = usePages(music.albums.list, albumsPage, PAGE_SIZE);

  return (
    <AlbumsFrame eyebrow={home === undefined ? undefined : plural(home.stats.albums, "album")}>
      <Paged
        paged={paged}
        skeleton={skeleton}
        empty={
          <p className="col-span-full font-sans text-md/md text-text-muted">
            No albums yet. They appear here as your library is scanned.
          </p>
        }
        renderItem={(album) => <AlbumCard key={album.id} album={album} />}
      />
    </AlbumsFrame>
  );
}
