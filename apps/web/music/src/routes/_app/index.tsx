import { homeShelves } from "@lar-media/player/home-shelves";
import type { HomeShelf, Personal } from "@lar-media/player/home-shelves";
import { usePlayer } from "@lar-media/player/react";
import { buttonClassName } from "@/components/ui/button";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Match } from "effect";
import { DiscIcon, FolderIcon } from "lucide-react";

import { ProgressBar, useActiveScan } from "@/components/library/scans";
import type { ActiveScan } from "@/components/library/scans";
import { MixShelf, SHELF_TITLES, Shelf, SongShelf } from "@/components/library/shelves";
import { AlbumContextMenu, PlaylistContextMenu } from "@/components/playlists/collection-menu";
import { ACCOUNT_LIBRARIES } from "@/lib/account-links";
import { jobEta, jobPercent } from "@/lib/job-progress";
import type { AlbumCard as Album } from "@/lib/models";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { preloadAllRows, useAllRows } from "@/lib/pages";
import { can } from "@/lib/permissions";
import { nameOf, useMe, useMusic, useQueryState, useRead } from "@/lib/platform";
import { quickTiles } from "@/lib/quick-tiles";
import { settledWithin } from "@/lib/settled-within";
import {
  AlbumCard,
  AlbumRowSkeleton,
  ArtistCircle,
  PageHeader,
  QuickTile,
  SectionHeader,
} from "@/components/library/cards";
import { formatCount, greeting, plural } from "@/lib/format";
import { useNow } from "@/lib/use-now";

const playlistsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

/**
 * How long Home waits for the shelves built from what the person plays before it opens without
 * them: about as long as the skeleton shows before its shortest stay ends.
 */
const PERSONAL_WAIT_MS = 1000;

export const Route = createFileRoute("/_app/")({
  loader: async ({ context: { platform } }) => {
    // The signed-in shell owns the session query, which the greeting reads, and its failure screen.
    await Promise.all([
      platform.music.library.home.preload({}),
      // The quick tiles mix playlists with albums, so they wait for both rather than reshuffle.
      preloadAllRows(platform.music.playlists.list, playlistsPage),
      // What the person plays decides which shelves Home shows, so Home waits for it rather than
      // push the page down when it lands, but only briefly: when it is slow or fails, Home opens
      // with the shelves its own answer gives (`usePersonal`).
      settledWithin(PERSONAL_WAIT_MS, platform.music.library.personal.preload({})),
    ]);
  },
  pendingComponent: HomeSkeleton,
  component: HomeScreen,
});

const firstName = (name: string): string => name.split(/\s+/)[0] ?? "";

const TILE_LINK =
  "absolute inset-0 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

const SHELF_ROW_SIZE = 6;

const JUST_FOUND = "Just found";

/**
 * Returns `undefined` on loading or failure so Home keeps rendering with its own query.
 */
const usePersonal = (): Personal | undefined => {
  const state = useQueryState(useMusic().library.personal, {});

  return state.status === "success" ? state.data : undefined;
};

const rotationOf = (shelves: ReadonlyArray<HomeShelf>): ReadonlyArray<Album> =>
  shelves.flatMap((shelf) => (shelf.kind === "rotation" ? shelf.albums : []));

function HomeScreen() {
  const active = useActiveScan();
  const music = useMusic();
  const home = useRead(music.library.home, {});
  const personal = usePersonal();
  const me = useMe();
  const playlists = useAllRows(music.playlists.list, playlistsPage);
  const player = usePlayer();
  const now = useNow(60_000);

  if (home === undefined || me === undefined) return <HomeSkeleton />;

  // A library with songs shows at once and its scan banner once the scan is known; an empty one
  // waits for it, so it never flashes the empty state while its first scan runs.
  if (home.stats.tracks === 0 && active === undefined) return <HomeSkeleton />;

  const scan = active ?? undefined;
  const name = firstName(nameOf(me));

  if (home.stats.tracks === 0 && scan === undefined)
    return <EmptyLibrary admin={can(me.role, "admin")} />;

  const shelves = homeShelves(home, personal);
  const rotation = rotationOf(shelves);
  const playingAlbum = player.status === "playing" ? player.track?.albumId : undefined;
  const scanning = scan !== undefined;
  const tiles = quickTiles(rotation, playlists ?? [], home.recentlyAdded);
  // While a scan runs, Recently added shows what it found; the first scan's starts out empty.
  const found = scanning && !shelves.some((shelf) => shelf.kind === "added");

  return (
    <div className="flex flex-col gap-row px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PageHeader
        eyebrow={
          scanning && home.stats.tracks === 0
            ? "First scan in progress"
            : plural(home.stats.tracks, "song")
        }
        title={
          scanning && home.stats.tracks === 0 ? `Welcome, ${name}` : `${greeting(now)}, ${name}`
        }
      />
      {scan === undefined ? null : <ScanBanner job={scan} />}
      {tiles.length > 0 && !(scanning && rotation.length === 0) ? (
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {tiles.map((tile) =>
            tile.kind === "album" ? (
              <AlbumContextMenu key={tile.album.id} album={tile.album}>
                <QuickTile
                  title={tile.album.title}
                  artUrl={tile.album.artUrl}
                  seed={tile.album.id}
                  playing={tile.album.id === playingAlbum}
                  to={
                    <Link
                      to="/albums/$albumId"
                      params={{ albumId: tile.album.id }}
                      aria-label={tile.album.title}
                      className={TILE_LINK}
                    />
                  }
                />
              </AlbumContextMenu>
            ) : (
              <PlaylistContextMenu key={tile.playlist.id} playlist={tile.playlist}>
                <QuickTile
                  title={tile.playlist.name}
                  artUrl={tile.playlist.artUrls[0] ?? null}
                  seed={tile.playlist.id}
                  playing={false}
                  to={
                    <Link
                      to="/playlists/$playlistId"
                      params={{ playlistId: tile.playlist.id }}
                      aria-label={tile.playlist.name}
                      className={TILE_LINK}
                    />
                  }
                />
              </PlaylistContextMenu>
            ),
          )}
        </div>
      ) : null}
      {shelves.map((shelf) => (
        <HomeShelfView key={shelf.kind} shelf={shelf} scanning={scanning} />
      ))}
      {found ? <JustFound /> : null}
    </div>
  );
}

function AlbumShelf({
  title,
  albums,
  to,
}: {
  readonly title: string;
  readonly albums: ReadonlyArray<Album>;
  readonly to?: "/albums";
}) {
  return (
    <Shelf title={title} to={to}>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:gap-5 xl:grid-cols-6">
        {albums.slice(0, SHELF_ROW_SIZE).map((album) => (
          <AlbumCard key={album.id} album={album} />
        ))}
      </div>
    </Shelf>
  );
}

function HomeShelfView({
  shelf,
  scanning,
}: {
  readonly shelf: HomeShelf;
  readonly scanning: boolean;
}) {
  return Match.value(shelf).pipe(
    Match.discriminatorsExhaustive("kind")({
      rotation: () => null,
      onRepeat: ({ songs }) => <SongShelf title={SHELF_TITLES.onRepeat} songs={songs} />,
      topArtists: ({ artists }) => (
        <Shelf title={SHELF_TITLES.topArtists} to="/artists">
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:gap-5 xl:grid-cols-6">
            {artists.slice(0, SHELF_ROW_SIZE).map((artist) => (
              <ArtistCircle key={artist.id} artist={artist} />
            ))}
          </div>
        </Shelf>
      ),
      mixes: ({ mixes }) => <MixShelf title={SHELF_TITLES.mixes} mixes={mixes} />,
      added: ({ albums }) =>
        scanning ? (
          <>
            <AlbumShelf title={JUST_FOUND} albums={albums} to="/albums" />
            <AlbumRowSkeleton />
          </>
        ) : (
          <AlbumShelf title={SHELF_TITLES.added} albums={albums} to="/albums" />
        ),
      forgotten: ({ songs }) => <SongShelf title={SHELF_TITLES.forgotten} songs={songs} />,
      neverPlayed: ({ albums }) => <AlbumShelf title={SHELF_TITLES.neverPlayed} albums={albums} />,
    }),
  );
}

/** Recently added while the first scan has found nothing yet: its title over a loading row. */
function JustFound() {
  return (
    <>
      <SectionHeader title={JUST_FOUND} to="/albums" />
      <AlbumRowSkeleton />
    </>
  );
}

function ScanBanner({ job }: { readonly job: ActiveScan }) {
  const now = useNow(1000, job.status === "running");
  const path = job.library;
  const percent = jobPercent(job) ?? 0;
  const eta = jobEta(job, now);

  return (
    <output className="flex flex-col gap-2.5 rounded-md bg-surface px-4 py-3.5">
      <span className="flex flex-wrap items-center gap-3">
        <span aria-hidden className="size-2 shrink-0 rounded-full bg-accent" />
        <span className="grow font-sans text-base/sm font-medium text-text">
          {job.status === "queued"
            ? `Waiting to scan ${path}.`
            : `Scanning ${path}. New albums appear as they're found.`}
        </span>
        {job.status === "queued" ? null : (
          <span className="font-mono text-xs/xs tracking-mono text-text-muted">
            {job.total === null
              ? formatCount(job.done ?? 0)
              : `${formatCount(job.done ?? 0)} / ${formatCount(job.total)}`}
            {eta === null ? "" : ` · ${eta}`}
          </span>
        )}
      </span>
      <ProgressBar percent={percent} className="h-0.75" label={`Scanning ${path}`} />
    </output>
  );
}

function EmptyLibrary({ admin }: { readonly admin: boolean }) {
  return (
    <div className="flex min-h-dvh-inset-sm flex-col items-center justify-center gap-8 px-6 py-12 text-center">
      <div className="flex size-24 shrink-0 items-center justify-center rounded-full bg-surface">
        <DiscIcon aria-hidden className="size-10 text-text-muted" strokeWidth={1.25} />
      </div>
      <div className="flex max-w-120 flex-col items-center gap-2.5">
        <h1 className="font-sans text-xl/xl font-heavy tracking-tight text-text">
          Nothing to play yet
        </h1>
        <p className="font-sans text-md/md text-text-muted">
          {admin
            ? "Point Lar Music at the folder where your music lives. Files stay where they are. We only read them."
            : "No library folder is shared with you yet. Ask an admin to add one, or to add you to theirs."}
        </p>
      </div>
      {admin ? (
        <a
          href={ACCOUNT_LIBRARIES}
          className={buttonClassName({ variant: "solid", className: "pl-4" })}
        >
          <FolderIcon aria-hidden />
          Add a library folder
        </a>
      ) : null}
    </div>
  );
}

const SIX = Array.from({ length: 6 }, (_, index) => index);

const sectionTitle = <SkeletonLine className="font-sans text-lg/lg" bar="h-3.5 w-45" />;

function HomeSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-row px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <div className="flex flex-col gap-1.5">
        <SkeletonLine className="font-mono text-xs/xs" bar="h-3 w-56" />
        <SkeletonLine className="font-sans text-2xl/2xl" bar="h-8 w-80 max-w-full" />
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {SIX.map((index) => (
          <Skeleton key={index} className="h-row-touch rounded-sm" />
        ))}
      </div>
      <div className="flex flex-col gap-4">
        {sectionTitle}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:gap-5 xl:grid-cols-6">
          {SIX.map((index) => (
            <div key={index} className="flex flex-col gap-2.5">
              <Skeleton className="aspect-square w-full rounded-md" />
              <div className="flex flex-col gap-0.5">
                <SkeletonLine className="font-sans text-base/sm" bar="h-2.5 w-[70%]" />
                <SkeletonLine className="font-sans text-sm/xs" bar="h-2.5 w-[45%]" />
              </div>
            </div>
          ))}
        </div>
      </div>
      <div className="flex flex-col gap-4">
        {sectionTitle}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 md:gap-5 xl:grid-cols-6">
          {SIX.map((index) => (
            <div key={index} className="flex flex-col items-center gap-2.5">
              <Skeleton className="aspect-square w-full rounded-full" />
              <SkeletonLine className="font-sans text-base/sm" bar="h-2.5 w-20" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
