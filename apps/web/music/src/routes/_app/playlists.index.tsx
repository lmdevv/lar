import { Button } from "@/components/ui/button";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { Link, createFileRoute } from "@tanstack/react-router";
import { ChevronRightIcon, HeartIcon, PlusIcon } from "lucide-react";

import { Artwork } from "@/components/library/artwork";
import { PageHeader } from "@/components/library/cards";
import { LikedContextMenu, PlaylistContextMenu } from "@/components/playlists/collection-menu";
import { useUi } from "@/components/shell/ui-state";
import { formatAgo, plural } from "@/lib/format";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { preloadAllRows, useAllRows } from "@/lib/pages";
import { useMusic } from "@/lib/platform";

/** The arguments of each page of your playlists, shared by the loader and the page. */
const playlistsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

/** The arguments of each page of playlists shared with you, shared by the loader and the page. */
const sharedPage = (paginationOpts: PageOpts) => ({ paginationOpts });

export const Route = createFileRoute("/_app/playlists/")({
  loader: async ({ context: { platform } }) => {
    // Shared with you, started with your playlists so it arrives with them.
    void preloadAllRows(platform.music.playlists.shared, sharedPage);
    await preloadAllRows(platform.music.playlists.list, playlistsPage);
  },
  pendingComponent: PlaylistsSkeleton,
  component: PlaylistsPage,
});

const rowClassName =
  "flex h-16 shrink-0 items-center gap-3.5 rounded-sm px-2 outline-none hover:bg-surface focus-visible:bg-surface [[data-popup-open]>&]:bg-surface";

const likedRow = (
  <LikedContextMenu>
    <Link to="/liked" className={rowClassName}>
      <span className="flex size-12 shrink-0 items-center justify-center rounded-sm bg-text">
        <HeartIcon aria-hidden className="size-6 text-accent" fill="currentColor" strokeWidth={0} />
      </span>
      <span className="flex min-w-0 grow flex-col gap-px">
        <span className="truncate font-sans text-base/sm font-medium text-text">Liked songs</span>
        <span className="font-sans text-sm/xs text-text-muted">Private to you</span>
      </span>
      <ChevronRightIcon aria-hidden className="size-5 text-text-muted" />
    </Link>
  </LikedContextMenu>
);

function PlaylistsHeader({ eyebrow }: { readonly eyebrow?: string | undefined }) {
  const { openNewPlaylist } = useUi();

  return (
    <PageHeader
      title="Playlists"
      eyebrow={eyebrow}
      reserveEyebrow
      actions={
        <Button variant="solid" className="pl-3.5" onClick={() => openNewPlaylist()}>
          <PlusIcon />
          New playlist
        </Button>
      }
    />
  );
}

function PlaylistsSkeleton() {
  return (
    <div className="flex flex-col gap-6 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PlaylistsHeader />
      <div className="flex flex-col">
        {likedRow}
        {Array.from({ length: 4 }, (_, index) => (
          <div key={index} aria-hidden className="flex h-16 shrink-0 items-center gap-3.5 px-2">
            <Skeleton className="size-12 shrink-0 rounded-sm" />
            <span className="flex min-w-0 grow flex-col gap-px">
              <SkeletonLine className="font-sans text-base/sm" bar="h-2.5 w-40 max-w-full" />
              <SkeletonLine className="font-sans text-sm/xs" bar="h-2.5 w-28" />
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

function PlaylistsPage() {
  const music = useMusic();
  const playlists = useAllRows(music.playlists.list, playlistsPage);
  const shared = useAllRows(music.playlists.shared, sharedPage);

  if (playlists === undefined) return <PlaylistsSkeleton />;

  return (
    <div className="flex flex-col gap-6 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PlaylistsHeader eyebrow={plural(playlists.length, "playlist")} />
      <div className="flex flex-col">
        {likedRow}
        {playlists.map((playlist) => (
          <PlaylistContextMenu key={playlist.id} playlist={playlist}>
            <Link
              to="/playlists/$playlistId"
              params={{ playlistId: playlist.id }}
              className={rowClassName}
            >
              <Artwork
                url={playlist.artUrls[0] ?? null}
                seed={playlist.id}
                className="size-12 rounded-sm"
              />
              <span className="flex min-w-0 grow flex-col gap-px">
                <span className="truncate font-sans text-base/sm font-medium text-text">
                  {playlist.name}
                </span>
                <span className="truncate font-sans text-sm/xs text-text-muted">
                  {plural(playlist.trackCount, "song")} · updated {formatAgo(playlist.updatedAt)}
                </span>
              </span>
              <ChevronRightIcon aria-hidden className="size-5 text-text-muted" />
            </Link>
          </PlaylistContextMenu>
        ))}
        {playlists.length === 0 ? (
          <p className="px-2 py-4 font-sans text-md/md text-text-muted">
            Playlists you make show up here. Start one with New playlist, or from any song's menu.
          </p>
        ) : null}
      </div>
      {shared === undefined || shared.length === 0 ? null : (
        <section aria-label="Shared with you" className="flex flex-col gap-2">
          <h2 className="font-sans text-lg/lg font-semibold tracking-tight text-text">
            Shared with you
          </h2>
          <div className="flex flex-col">
            {shared.map((playlist) => (
              <PlaylistContextMenu key={playlist.id} playlist={playlist}>
                <Link
                  to="/playlists/$playlistId"
                  params={{ playlistId: playlist.id }}
                  className={rowClassName}
                >
                  <Artwork
                    url={playlist.artUrls[0] ?? null}
                    seed={playlist.id}
                    className="size-12 rounded-sm"
                  />
                  <span className="flex min-w-0 grow flex-col gap-px">
                    <span className="truncate font-sans text-base/sm font-medium text-text">
                      {playlist.name}
                    </span>
                    <span className="truncate font-sans text-sm/xs text-text-muted">
                      {playlist.owner?.name ?? "Someone"} ·{" "}
                      {playlist.access === "collaborator" ? "you can edit" : "view only"} ·{" "}
                      {plural(playlist.trackCount, "song")}
                    </span>
                  </span>
                  <ChevronRightIcon aria-hidden className="size-5 text-text-muted" />
                </Link>
              </PlaylistContextMenu>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
