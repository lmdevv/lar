import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { createFileRoute } from "@tanstack/react-router";
import { SearchIcon, ShuffleIcon } from "lucide-react";
import { useDeferredValue, useState } from "react";

import { PageHeader, usePlayTracks } from "@/components/library/cards";
import { ListTail } from "@/components/library/paged";
import { TrackList, TrackListSkeleton, householdRows } from "@/components/library/track-list";
import { formatTotal, plural } from "@/lib/format";
import { readPages } from "@/lib/pages";
import { preloadFirstPage, usePages } from "@lar-media/ui/lib/pages";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { useMusic, useRead } from "@/lib/platform";
import { useHeld } from "@/lib/use-held";

const PAGE_SIZE = 100;

/** The arguments of each page of every song, shared by the loader and the list. */
const songsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

export const Route = createFileRoute("/_app/songs")({
  loader: async ({ context: { platform } }) => {
    // The header's counts, started with the list so they arrive with it.
    void platform.music.library.home.preload({});
    await preloadFirstPage(platform.music.tracks.list, songsPage, PAGE_SIZE);
  },
  pendingComponent: SongsSkeleton,
  component: SongsPage,
});

function SongsSkeleton() {
  return (
    <div className="flex flex-col gap-7 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PageHeader
        reserveEyebrow
        title="Songs"
        actions={
          <div aria-hidden className="flex w-full items-center gap-2 sm:w-auto">
            <Skeleton className="h-9 w-full min-w-0 shrink grow rounded-sm sm:w-sidebar sm:grow-0" />
            <Skeleton className="h-9 w-30 shrink-0 rounded-full" />
          </div>
        }
      />
      <TrackListSkeleton header />
    </div>
  );
}

const SHUFFLE_LIMIT = 2000;

function SongsPage() {
  const music = useMusic();
  const home = useRead(music.library.home, {});
  const [filter, setFilter] = useState("");
  const query = useDeferredValue(filter.trim());
  const play = usePlayTracks();
  const [shuffling, setShuffling] = useState(false);

  const shuffleAll = async () => {
    setShuffling(true);
    // A failure shows as a toast; the play never rejects.
    await play(
      readPages((paginationOpts) => music.tracks.list({ paginationOpts }), SHUFFLE_LIMIT),
      { shuffle: true },
    );
    setShuffling(false);
  };

  return (
    <div className="flex flex-col gap-7 px-6 pt-6 pb-12 md:px-10 md:pt-row lg:px-12">
      <PageHeader
        eyebrow={
          home === undefined
            ? undefined
            : `${plural(home.stats.tracks, "song")} · ${formatTotal(home.stats.durationMs)} of music`
        }
        reserveEyebrow
        title="Songs"
        actions={
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <Input
              size="sm"
              type="search"
              aria-label="Filter songs"
              placeholder="Filter songs"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              fieldClassName="h-9 min-w-0 shrink grow rounded-sm sm:w-sidebar sm:grow-0"
              start={<SearchIcon aria-hidden />}
            />
            <Button
              variant="solid"
              size="sm"
              className="pl-3"
              pending={shuffling}
              onClick={() => void shuffleAll()}
            >
              <ShuffleIcon />
              Shuffle all
            </Button>
          </div>
        }
      />
      {query.length > 0 ? <FilteredSongs query={query} /> : <AllSongs />}
    </div>
  );
}

function FilteredSongs({ query }: { readonly query: string }) {
  const results = useRead(useMusic().library.search, { query, limit: 50 });
  const shown = useHeld(results);

  if (shown === undefined) return <TrackListSkeleton header />;

  if (shown.tracks.length === 0) {
    return <p className="font-sans text-md/md text-text-muted">No songs match “{query}”.</p>;
  }

  return (
    <div
      className={results === undefined ? "opacity-(--opacity-muted) transition-opacity" : undefined}
    >
      <TrackList
        tracks={shown.tracks}
        variant="list"
        label={`Songs matching ${query}`}
        rowActions={householdRows}
      />
    </div>
  );
}

function AllSongs() {
  const music = useMusic();
  const paged = usePages(music.tracks.list, songsPage, PAGE_SIZE);

  if (paged.status === "loading") return <TrackListSkeleton header />;

  if (paged.status === "failed") throw new Error(paged.message);

  if (paged.rows.length === 0 && paged.next.kind === "done") {
    return (
      <p className="font-sans text-md/md text-text-muted">
        No songs yet. They appear here as your library is scanned.
      </p>
    );
  }

  return (
    <div className="flex flex-col">
      <TrackList
        tracks={paged.rows}
        variant="list"
        label="Songs"
        windowing="always"
        rowActions={householdRows}
      />
      <ListTail paged={paged} skeleton={<TrackListSkeleton />} />
    </div>
  );
}
