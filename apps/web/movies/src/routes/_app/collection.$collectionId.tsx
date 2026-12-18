import { CollectionEditor } from "@/components/browse/collection-editor";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { Link, createFileRoute } from "@tanstack/react-router";

import { asCollectionId } from "@/lib/catalog";
import { Block, PosterGridSkeleton } from "@/components/browse/skeletons";
import { TitlePosterCard } from "@/components/browse/title-cards";
import { PosterGrid } from "@/components/browse/title-grid-page";
import { artworkUrl } from "@/lib/artwork";
import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";
import { plural, titleFacts } from "@/lib/format";

export const Route = createFileRoute("/_app/collection/$collectionId")({
  params: {
    parse: (raw) => ({ collectionId: asCollectionId(raw.collectionId) }),
    stringify: (params) => ({ collectionId: params.collectionId }),
  },
  staticData: { hero: true },
  loader: ({ context: { platform }, params: { collectionId } }) =>
    platform.movies.collections.get.preload({ collectionId }),
  pendingComponent: CollectionSkeleton,
  component: CollectionPage,
});

/** The collection page while it loads: the backdrop with the name and count, then its posters. */
function CollectionSkeleton() {
  return (
    <div aria-busy className="flex flex-col pb-20">
      <div className="flex h-110 flex-col justify-end bg-surface-raised px-4 pb-8 md:px-page-gutter">
        <div className="mx-auto flex w-full max-w-content flex-col gap-3">
          <Block tone="bar" className="h-14 w-60 rounded-inner md:w-90" />
          <Block tone="bar" className="h-4.5 w-20 rounded-bar" />
        </div>
      </div>
      <div className="w-full px-4 pt-6 md:px-page-gutter">
        <div className="mx-auto w-full max-w-content">
          <PosterGridSkeleton count={7} />
        </div>
      </div>
    </div>
  );
}

function CollectionPage() {
  const platform = usePlatform();
  const { collectionId } = Route.useParams();
  const collection = usePlatformQuery(platform.movies.collections.get, { collectionId });

  if (collection.status === "loading") return <CollectionSkeleton />;

  if (collection.status === "error") {
    const missing = isFailure(collection.error, "NotFound");

    return (
      <div className="flex min-h-[70svh] items-center justify-center px-6 md:pt-17">
        <CalmState
          title={missing ? "This collection isn't here" : "This collection didn't load"}
          description={missing ? undefined : describeFailure(collection.error)}
          actions={
            <>
              {missing ? null : <Button onClick={collection.retry}>Try again</Button>}
              <Link to="/collections" className={buttonVariants({ variant: "subtle" })}>
                All collections
              </Link>
            </>
          }
        />
      </div>
    );
  }

  const { data } = collection;

  const backdrop = artworkUrl(
    data.artwork.backdrop ??
      data.artwork.poster ??
      data.titles.find((title) => title.artwork.backdrop !== null)?.artwork.backdrop ??
      null,
    "backdrop",
  );

  return (
    <div className="flex flex-col pb-20">
      <title>{`${data.name} · Lar Movies`}</title>
      <div
        className="relative isolate flex h-110 flex-col justify-end bg-dark-surface bg-cover bg-center px-4 pb-8 md:px-page-gutter"
        style={backdrop === undefined ? undefined : { backgroundImage: `url("${backdrop}")` }}
      >
        <div
          aria-hidden
          className="absolute inset-0 -z-10 bg-linear-to-b from-dark-bg/55 via-transparent via-20% to-page to-92%"
        />
        <div className="mx-auto flex w-full max-w-content flex-col gap-3">
          <h1 className="line-clamp-2 wrap-anywhere text-display/display font-hero tracking-display text-text">
            {data.name}
          </h1>
          <p className="text-label/label text-text-muted">
            {plural(data.titles.length, "title", "titles")}
          </p>
          {data.revision === null ? null : <CollectionEditor collection={data} />}
          {data.overview === null ? null : (
            <p className="max-h-36 overflow-y-auto wrap-anywhere max-w-170 text-lead/6.75 text-text">
              {data.overview}
            </p>
          )}
        </div>
      </div>
      <div className="w-full px-4 pt-6 md:px-page-gutter">
        <div className="mx-auto w-full max-w-content">
          <PosterGrid>
            {data.titles.map((title) => (
              <TitlePosterCard
                key={title.id}
                title={title}
                subtitle={titleFacts(title) || undefined}
                className="w-full"
              />
            ))}
          </PosterGrid>
        </div>
      </div>
    </div>
  );
}
