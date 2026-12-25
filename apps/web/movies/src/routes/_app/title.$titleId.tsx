import { useMayShareGuests } from "@lar-media/sdk/react/guest-links";
import { openingPageArgs } from "@lar-media/contracts/opening-season";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { preloadFirstPage } from "@lar-media/ui/lib/pages";
import { Link, createFileRoute } from "@tanstack/react-router";

import { asTitleId } from "@/lib/catalog";
import { Block } from "@/components/browse/skeletons";
import { TitleDetailView } from "@/components/browse/title-detail";
import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";
import { useScopes } from "@/session/session";

export const Route = createFileRoute("/_app/title/$titleId")({
  params: {
    parse: (raw) => ({ titleId: asTitleId(raw.titleId) }),
    stringify: (params) => ({ titleId: params.titleId }),
  },
  staticData: { hero: true },
  loader: async ({ context: { platform }, params: { titleId } }) => {
    // The page's other queries start with the title's, so they arrive with it rather than a round
    // trip after it. The episodes page is the one the list opens on; a movie's is empty.
    void platform.movies.titles.versions.preload({ titleId });
    void preloadFirstPage(platform.movies.titles.episodes, (paginationOpts) =>
      openingPageArgs(titleId, paginationOpts),
    );
    void platform.movies.titles.similar.preload({ titleId });
    void platform.movies.collections.ofTitle.preload({ titleId });
    void platform.movies.segments.canEdit.preload({ titleId });
    void preloadFirstPage(platform.movies.extras.list, (paginationOpts) => ({
      titleId,
      paginationOpts,
    }));
    await platform.movies.titles.get.preload({ titleId });
  },
  pendingComponent: TitleSkeleton,
  component: TitlePage,
});

function TitleSkeleton() {
  return (
    <div aria-busy className="flex flex-col">
      <div className="flex h-96 flex-col justify-end bg-surface-raised px-4 pb-6 md:h-145 md:px-page-gutter md:pb-8">
        <div className="mx-auto flex w-full max-w-content flex-col gap-3.5">
          <Block tone="bar" className="h-14 w-64 rounded-inner md:h-26 md:w-140" />
          <Block tone="bar" className="h-6 w-72 rounded-poster md:w-90" />
        </div>
      </div>
      <div className="w-full px-4 pt-4 md:px-page-gutter md:pt-0">
        <div className="mx-auto flex w-full max-w-content flex-col gap-4 md:gap-5">
          <Block tone="bar" className="h-6 w-60 rounded-bar md:w-72" />
          <Block className="h-12 w-35 rounded-control" />
          <div className="flex max-w-170 flex-col gap-2 pt-2">
            <Block tone="bar" className="h-4 w-full rounded-bar" />
            <Block tone="bar" className="h-4 w-full rounded-bar" />
            <Block tone="bar" className="h-4 w-2/3 rounded-bar" />
          </div>
        </div>
      </div>
    </div>
  );
}

function TitlePage() {
  const platform = usePlatform();
  const { titleId } = Route.useParams();
  const scopes = useScopes();
  const mayShareGuests = useMayShareGuests();
  const title = usePlatformQuery(platform.movies.titles.get, { titleId });

  if (title.status === "loading") return <TitleSkeleton />;

  if (title.status === "error") {
    const missing = isFailure(title.error, "NotFound");

    return (
      <div className="flex min-h-[70svh] items-center justify-center px-6 pt-17">
        <CalmState
          title={missing ? "This title isn't here" : "This title didn't load"}
          description={missing ? undefined : describeFailure(title.error)}
          actions={
            <>
              {missing ? null : <Button onClick={title.retry}>Try again</Button>}
              <Link to="/" className={buttonVariants({ variant: "subtle" })}>
                Go home
              </Link>
            </>
          }
        />
      </div>
    );
  }

  return (
    <>
      <title>{`${title.data.name} · Lar Movies`}</title>
      <TitleDetailView
        key={titleId}
        title={title.data}
        canManage={scopes.has("movies:edit")}
        mayShareGuests={mayShareGuests}
      />
    </>
  );
}
