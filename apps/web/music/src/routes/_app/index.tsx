import { homeShelves } from "@lar-media/player/home-shelves";
import type { HomeShelf, Personal } from "@lar-media/player/home-shelves";
import { usePlayer } from "@lar-media/player/react";
import { buttonClassName } from "@/components/ui/button";
import { Skeleton, SkeletonLine } from "@/components/ui/skeleton";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Match } from "effect";
import { DiscIcon, FolderIcon } from "lucide-react";
import type { ReactNode } from "react";

import { ArtistCredits } from "@/components/library/artist-credits";
import { Artwork } from "@/components/library/artwork";
import { ProgressBar, useActiveScan } from "@/components/library/scans";
import type { ActiveScan } from "@/components/library/scans";
import { MixShelf, PHONE_RAIL, SHELF_TITLES, Shelf, SongShelf } from "@/components/library/shelves";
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
import { formatCount, greeting, initial, plural } from "@/lib/format";
import { placeholderAt } from "@/lib/art";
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

/** How many albums or artists a desktop shelf shows: one row at the widest. */
const DESKTOP_ROW = 6;

/** Recently added's title on the desktop while a scan runs. */
const JUST_FOUND = "Just found";

/**
 * The shelves built from what the person plays, or `undefined` while they load or after they
 * failed, which never takes Home down: Home then shows what its own answer gives.
 */
const usePersonal = (): Personal | undefined => {
  const state = useQueryState(useMusic().library.personal, {});

  return state.status === "success" ? state.data : undefined;
};

/** The albums of Home's Back in rotation shelf, which the desktop shows as quick tiles. */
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
    <>
      <div className="hidden flex-col gap-row px-12 pt-row pb-12 lg:flex">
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
          <div className="grid grid-cols-2 gap-2 xl:grid-cols-3">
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
          <DesktopShelf key={shelf.kind} shelf={shelf} scanning={scanning} />
        ))}
        {found ? <JustFound /> : null}
      </div>
      <PhoneHome
        name={nameOf(me)}
        shelves={shelves}
        scan={scan === undefined ? null : <ScanBanner job={scan} />}
      />
    </>
  );
}

/** A desktop shelf of albums: one row of album covers. */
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
      <div className="grid grid-cols-3 gap-5 xl:grid-cols-6">
        {albums.slice(0, DESKTOP_ROW).map((album) => (
          <AlbumCard key={album.id} album={album} />
        ))}
      </div>
    </Shelf>
  );
}

/**
 * The desktop's view of one Home shelf. Back in rotation is the quick tiles above the shelves. While
 * a scan runs, Recently added is titled for what the scan found, with a row still loading under it.
 */
function DesktopShelf({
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
          <div className="grid grid-cols-3 gap-5 xl:grid-cols-6">
            {artists.slice(0, DESKTOP_ROW).map((artist) => (
              <ArtistCircle key={artist.id} artist={artist} />
            ))}
          </div>
        </Shelf>
      ),
      mixes: ({ mixes }) => <MixShelf mixes={mixes} />,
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
    <div className="flex min-h-full flex-col items-center justify-center gap-8 px-6 py-12 text-center lg:min-h-dvh-inset-sm">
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

/** A desktop section title's line. */
const sectionTitle = <SkeletonLine className="font-sans text-lg/lg" bar="h-3.5 w-45" />;

/** A phone section title's line. */
const phoneSectionTitle = (
  <SkeletonLine className="px-5 font-sans text-phone-title leading-lg" bar="h-4 w-36" />
);

/** Home's shape while it loads, at desktop and phone width, laid out as the loaded page is. */
function HomeSkeleton() {
  return (
    <div aria-hidden>
      <div className="hidden flex-col gap-row px-12 pt-row pb-12 lg:flex">
        <div className="flex flex-col gap-1.5">
          <SkeletonLine className="font-mono text-xs/xs" bar="h-3 w-56" />
          <SkeletonLine className="font-sans text-2xl/2xl" bar="h-8 w-80 max-w-full" />
        </div>
        <div className="grid grid-cols-2 gap-2 xl:grid-cols-3">
          {SIX.map((index) => (
            <Skeleton key={index} className="h-row-touch rounded-sm" />
          ))}
        </div>
        <div className="flex flex-col gap-4">
          {sectionTitle}
          <div className="grid grid-cols-3 gap-5 xl:grid-cols-6">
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
          <div className="grid grid-cols-3 gap-5 xl:grid-cols-6">
            {SIX.map((index) => (
              <div key={index} className="flex flex-col items-center gap-2.5">
                <Skeleton className="aspect-square w-full rounded-full" />
                <SkeletonLine className="font-sans text-base/sm" bar="h-2.5 w-20" />
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="flex flex-col gap-7.5 pt-safe-top lg:hidden">
        <div className="flex items-end justify-between px-5">
          <span className="font-sans text-phone-large-title leading-10.25 font-heavy tracking-tighter text-text">
            Home
          </span>
          <Skeleton className="mb-1 size-8.5 rounded-full" />
        </div>
        <div className="flex flex-col gap-3">
          {phoneSectionTitle}
          <div className="flex gap-3 overflow-hidden px-5">
            {SIX.slice(0, 2).map((index) => (
              <Skeleton key={index} className="h-80 w-62.5 shrink-0 rounded-phone-card" />
            ))}
          </div>
        </div>
        <div className="flex flex-col gap-3">
          {phoneSectionTitle}
          <div className="flex gap-3 overflow-hidden px-5">
            {SIX.slice(0, 3).map((index) => (
              <div key={index} className="flex w-42.5 shrink-0 flex-col gap-1.5">
                <Skeleton className="size-42.5 rounded-phone-art" />
                <div className="flex flex-col">
                  <SkeletonLine className="font-sans text-sm/sm" bar="h-2.5 w-28" />
                  <SkeletonLine className="font-sans text-sm/sm" bar="h-2.5 w-20" />
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The phone's large album cards, with the title and artist on the cover. */
function PhoneCards({ albums }: { readonly albums: ReadonlyArray<Album> }) {
  return (
    <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto scroll-px-5 px-5 [scrollbar-width:none]">
      {albums.slice(0, 8).map((album) => (
        <AlbumContextMenu key={album.id} album={album}>
          <Link
            to="/albums/$albumId"
            params={{ albumId: album.id }}
            className="shrink-0 snap-start"
          >
            <Artwork
              url={album.artUrl}
              seed={album.id}
              className="flex h-80 w-62.5 flex-col justify-end rounded-phone-card p-4"
            >
              <span
                aria-hidden
                className="absolute inset-x-0 bottom-0 h-1/2 bg-linear-to-t from-dark-canvas/65 to-transparent"
              />
              <span className="relative font-sans text-phone-card leading-lg font-heavy tracking-snug text-dark-text drop-shadow-sm">
                {album.title}
              </span>
              <span className="relative pt-1 font-sans text-sm/sm text-dark-text/75">
                <ArtistCredits item={album} links={false} />
              </span>
            </Artwork>
          </Link>
        </AlbumContextMenu>
      ))}
    </div>
  );
}

/** The phone's row of album covers, each with its title and artist under it. */
function PhoneCovers({ albums }: { readonly albums: ReadonlyArray<Album> }) {
  return (
    <div className={PHONE_RAIL}>
      {albums.map((album) => (
        <AlbumContextMenu key={album.id} album={album}>
          <Link
            to="/albums/$albumId"
            params={{ albumId: album.id }}
            className="flex w-42.5 shrink-0 snap-start flex-col gap-1.5"
          >
            <Artwork url={album.artUrl} seed={album.id} className="size-42.5 rounded-phone-art" />
            <span className="flex flex-col">
              <span className="truncate font-sans text-sm/sm text-text">{album.title}</span>
              <span className="truncate font-sans text-sm/sm text-text-muted">
                <ArtistCredits item={album} links={false} />
              </span>
            </span>
          </Link>
        </AlbumContextMenu>
      ))}
    </div>
  );
}

/** The phone's view of one Home shelf: large cards for Back in rotation, rows of the rest. */
function PhoneShelf({ shelf }: { readonly shelf: HomeShelf }) {
  return Match.value(shelf).pipe(
    Match.discriminatorsExhaustive("kind")({
      rotation: ({ albums }) => (
        <Shelf title={SHELF_TITLES.rotation} to="/albums" phone>
          <PhoneCards albums={albums} />
        </Shelf>
      ),
      onRepeat: ({ songs }) => <SongShelf title={SHELF_TITLES.onRepeat} songs={songs} phone />,
      topArtists: ({ artists }) => (
        <Shelf title={SHELF_TITLES.topArtists} to="/artists" phone>
          <div className={PHONE_RAIL}>
            {artists.map((artist) => (
              <ArtistCircle key={artist.id} artist={artist} className="w-28 shrink-0 snap-start" />
            ))}
          </div>
        </Shelf>
      ),
      mixes: ({ mixes }) => <MixShelf mixes={mixes} phone />,
      added: ({ albums }) => (
        <Shelf title={SHELF_TITLES.added} to="/albums" phone>
          <PhoneCovers albums={albums} />
        </Shelf>
      ),
      forgotten: ({ songs }) => <SongShelf title={SHELF_TITLES.forgotten} songs={songs} phone />,
      neverPlayed: ({ albums }) => (
        <Shelf title={SHELF_TITLES.neverPlayed} phone>
          <PhoneCovers albums={albums} />
        </Shelf>
      ),
    }),
  );
}

function PhoneHome({
  name,
  shelves,
  scan,
}: {
  readonly name: string;
  readonly shelves: ReadonlyArray<HomeShelf>;
  readonly scan: ReactNode;
}) {
  return (
    <div className="flex flex-col gap-7.5 pt-safe-top lg:hidden">
      <div className="flex items-end justify-between px-5">
        <h1 className="font-sans text-phone-large-title leading-10.25 font-heavy tracking-tighter text-text">
          Home
        </h1>
        <Link
          to="/settings"
          aria-label="Settings"
          className="mb-1 flex size-8.5 items-center justify-center rounded-full font-sans text-base/sm font-semibold text-text-inverse dark:text-text"
          style={{ backgroundImage: placeholderAt(1) }}
        >
          {initial(name)}
        </Link>
      </div>
      {scan === null ? null : <div className="px-5">{scan}</div>}
      {shelves.map((shelf) => (
        <PhoneShelf key={shelf.kind} shelf={shelf} />
      ))}
    </div>
  );
}
