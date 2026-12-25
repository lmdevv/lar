import { NewCollection } from "@/components/browse/collection-editor";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { preloadFirstPage, useAllPages } from "@lar-media/ui/lib/pages";
import { createFileRoute } from "@tanstack/react-router";

import { CollectionCard } from "@/components/browse/collection-card";
import { Block, PosterGridSkeleton } from "@/components/browse/skeletons";
import { GridHeader, GridPageSkeleton, PosterGrid } from "@/components/browse/title-grid-page";
import { collectionsPage } from "@/lib/catalog";
import { plural } from "@/lib/format";

export const Route = createFileRoute("/_app/collections")({
  head: () => ({ meta: [{ title: "Collections · Lar Movies" }] }),
  loader: ({ context: { platform } }) =>
    preloadFirstPage(platform.movies.collections.list, collectionsPage),
  pendingComponent: () => (
    <GridPageSkeleton
      heading="Collections"
      controls={<Block tone="bar" className="h-10 w-35 rounded-control" />}
    />
  ),
  component: CollectionsPage,
});

function CollectionsPage() {
  const platform = usePlatform();
  const collections = useAllPages(platform.movies.collections.list, collectionsPage);

  const complete = collections.status === "ready" && collections.next.kind === "done";

  return (
    <div className="mx-auto box-content max-w-content px-4 md:px-page-gutter">
      <GridHeader
        controls={<NewCollection />}
        title="Collections"
        count={complete ? plural(collections.rows.length, "collection", "collections") : undefined}
      />
      {collections.status === "loading" ? (
        <PosterGridSkeleton />
      ) : collections.status === "failed" ? (
        <CalmState
          className="py-24"
          title="Collections didn't load"
          description={collections.message}
          actions={<Button onClick={collections.retry}>Try again</Button>}
        />
      ) : collections.rows.length === 0 && complete ? (
        <CalmState className="py-24" title="No collections yet" />
      ) : (
        <PosterGrid>
          {collections.rows.map((collection) => (
            <CollectionCard key={collection.id} collection={collection} className="w-full" />
          ))}
        </PosterGrid>
      )}
    </div>
  );
}
