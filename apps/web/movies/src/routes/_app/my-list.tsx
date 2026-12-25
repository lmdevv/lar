import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { preloadFirstPage, useAllPages } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { Link, createFileRoute } from "@tanstack/react-router";

import { Block, PosterGridSkeleton } from "@/components/browse/skeletons";
import { TitlePosterCard } from "@/components/browse/title-cards";
import { GridHeader, GridPageSkeleton, PosterGrid } from "@/components/browse/title-grid-page";
import { plural, titleFacts } from "@/lib/format";

/** The arguments of each page of the list, shared by the loader and the page. */
const listPage = (paginationOpts: PageOpts) => ({ paginationOpts });

export const Route = createFileRoute("/_app/my-list")({
  head: () => ({ meta: [{ title: "My List · Lar Movies" }] }),
  loader: ({ context: { platform } }) => preloadFirstPage(platform.movies.myList.list, listPage),
  pendingComponent: () => (
    <GridPageSkeleton
      heading="My List"
      controls={<Block tone="bar" className="h-10 w-24 rounded-control" />}
    />
  ),
  component: MyListPage,
});

function MyListPage() {
  const platform = usePlatform();
  const list = useAllPages(platform.movies.myList.list, listPage);
  const complete = list.status === "ready" && list.next.kind === "done";

  return (
    <div className="mx-auto box-content max-w-content px-4 md:px-page-gutter">
      <GridHeader
        title="My List"
        controls={
          <Button variant="subtle" render={<Link to="/playlists" />}>
            Playlists
          </Button>
        }
        count={complete ? plural(list.rows.length, "title", "titles") : undefined}
      />
      {list.status === "loading" ? (
        <PosterGridSkeleton />
      ) : list.status === "failed" ? (
        <CalmState
          className="py-24"
          title="My List didn't load"
          description={list.message}
          actions={<Button onClick={list.retry}>Try again</Button>}
        />
      ) : list.rows.length === 0 && complete ? (
        <CalmState className="py-24" title="Nothing on your list yet" />
      ) : (
        <PosterGrid>
          {list.rows.map((title) => (
            <TitlePosterCard
              key={title.id}
              title={title}
              subtitle={titleFacts(title) || undefined}
              className="w-full"
            />
          ))}
        </PosterGrid>
      )}
    </div>
  );
}
