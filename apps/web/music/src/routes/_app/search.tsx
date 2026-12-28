import { usePlayer } from "@lar-media/player/react";
import { StationSearch } from "@/components/radio/station-search";
import { Segmented } from "@/components/ui/segmented";
import { Button } from "@/components/ui/button";
import { Chip } from "@/components/ui/chip";
import { cn } from "@/lib/utils";
import { Link, createFileRoute, useNavigate } from "@tanstack/react-router";
import { Match, Schema } from "effect";
import { PlayIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ArtistAvatar } from "@/components/library/artist-avatar";
import { ArtistCredits } from "@/components/library/artist-credits";
import { Artwork, PlayingBars } from "@/components/library/artwork";
import { usePlayAlbum, usePlayArtist, usePlayTracks } from "@/components/library/cards";
import { MixShelf } from "@/components/library/shelves";
import { AlbumContextMenu, ArtistContextMenu } from "@/components/playlists/collection-menu";
import { TrackMenu } from "@/components/playlists/track-menu";
import { SEARCH_INPUT_ID } from "@/components/shell/keyboard";
import { ACCOUNT_LIBRARIES } from "@/lib/account-links";
import { artistCount, formatCount, formatDuration } from "@/lib/format";
import type { AlbumCard as Album, ArtistCard as Artist, SearchResults, Track } from "@/lib/models";
import { useMe, useMusic, useQueryState, useRead } from "@/lib/platform";
import { foldSearchText } from "@/lib/search-text";
import { useHeld } from "@/lib/use-held";
import { useSettled } from "@/lib/use-settled";

const scopes = [
  { value: "all", label: "All" },
  { value: "songs", label: "Songs" },
  { value: "albums", label: "Albums" },
  { value: "artists", label: "Artists" },
  { value: "radio", label: "Radio" },
] as const;

type Scope = (typeof scopes)[number]["value"];

const SearchParams = Schema.Struct({
  q: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(Schema.Literals(scopes.map((option) => option.value))),
  genre: Schema.optionalKey(Schema.String),
});

export const Route = createFileRoute("/_app/search")({
  validateSearch: Schema.toStandardSchemaV1(SearchParams),
  component: SearchPage,
});

const DEBOUNCE_MS = 120;

const focusOnMount = (input: HTMLInputElement | null): void => {
  input?.focus({ preventScroll: true });
};

const LIMIT = 24;

const useDebounced = (value: string, delayMs: number): string => {
  const [settled, setSettled] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), delayMs);

    return () => window.clearTimeout(timer);
  }, [value, delayMs]);

  return settled;
};

interface ShownSearch {
  readonly results: SearchResults | null;
  readonly updating: boolean;
  readonly forQuery: string;
}

const useSearch = (query: string): ShownSearch => {
  const settled = useDebounced(query.trim(), DEBOUNCE_MS);

  const live = useRead(
    useMusic().library.search,
    settled.length === 0 ? "skip" : { query: settled, limit: LIMIT },
  );

  const shown = useHeld(
    useMemo(
      () => (live === undefined ? undefined : { results: live, query: settled }),
      [live, settled],
    ),
  );

  if (query.trim().length === 0) return { results: null, updating: false, forQuery: "" };

  return {
    results: shown?.results ?? null,
    updating: live === undefined || settled !== query.trim(),
    forQuery: shown?.query ?? settled,
  };
};

const countResults = (results: SearchResults): number =>
  results.tracks.length + results.albums.length + results.artists.length;

function SearchPage() {
  const { q = "", scope: requested = "all", genre } = Route.useSearch();
  const me = useMe();
  const canListen = me !== undefined && me.role !== "guest";
  const scope = requested === "radio" && !canListen ? "all" : requested;
  const radio = scope === "radio";
  const stationQuery = useDebounced(radio ? q.trim() : "", DEBOUNCE_MS);
  const navigate = useNavigate();
  const { results: found, updating, forQuery } = useSearch(radio ? "" : q);

  const results =
    found === null || scope === "all"
      ? found
      : {
          tracks: scope === "songs" ? found.tracks : [],
          albums: scope === "albums" ? found.albums : [],
          artists: scope === "artists" ? found.artists : [],
        };

  const total = results === null ? null : countResults(results);

  const setQuery = (value: string, next: Scope = scope) =>
    void navigate({ to: "/search", search: { q: value, scope: next }, replace: true });

  const choose = (label: string) =>
    void navigate({ to: "/search", search: { scope: "radio", genre: label }, replace: true });

  return (
    <div className="flex flex-col gap-8 px-6 pt-6 pb-12 md:px-10 md:pt-8 lg:px-12">
      <h1 className="sr-only">Search</h1>
      <div className="flex flex-col gap-2">
        <div className="flex h-row-touch shrink-0 items-center gap-3.5 rounded-md border-field border-transparent bg-surface px-4.5 has-focus-visible:border-accent">
          <SearchIcon aria-hidden className="size-5.5 text-text" />
          <input
            id={SEARCH_INPUT_ID}
            ref={focusOnMount}
            type="search"
            aria-label={radio ? "Search stations" : "Search your library"}
            placeholder={radio ? "Find a station" : "Artists, songs, albums"}
            value={radio ? (genre ?? q) : q}
            onChange={(event) => setQuery(event.target.value)}
            className="h-full min-w-0 grow bg-transparent font-sans text-lg/md text-text outline-none placeholder:text-text-muted [&::-webkit-search-cancel-button]:hidden"
          />
          {total === null || q.trim().length === 0 ? null : (
            <span
              aria-live="polite"
              className="shrink-0 font-mono text-xs/xs tracking-mono text-text-muted"
            >
              {updating ? "SEARCHING…" : `${formatCount(total)} RESULTS`}
            </span>
          )}
          {radio && (genre ?? q) ? (
            <Button
              variant="icon"
              size="icon"
              aria-label="Clear search"
              onClick={() => setQuery("")}
            >
              <XIcon />
            </Button>
          ) : null}
        </div>
        <Segmented
          variant="underline"
          label="Search in"
          value={scope}
          options={canListen ? scopes : scopes.filter((item) => item.value !== "radio")}
          onChange={(next) => setQuery(genre ?? q, next)}
          className="border-b border-border"
        />
      </div>
      {radio ? (
        <StationSearch query={stationQuery} genre={genre} choose={choose} />
      ) : q.trim().length === 0 ? (
        <Decades />
      ) : results === null ? (
        <p className="font-sans text-md/md text-text-muted">Searching…</p>
      ) : total === 0 && !updating ? (
        <NoResults query={forQuery} onClear={() => setQuery("")} />
      ) : (
        <div
          className={cn("transition-opacity", updating && "opacity-(--opacity-muted)")}
          aria-busy={updating}
        >
          <SearchResultsView results={results} query={forQuery} scope={scope} />
        </div>
      )}
    </div>
  );
}

/**
 * What Search shows before a query: a mix for each decade the listener may play. Nothing while
 * they load, and a sentence about Search when there are none or the read failed. It asks once Search
 * has settled empty, so the results for someone already typing do not wait for it.
 */
function Decades() {
  const decades = useQueryState(useMusic().library.decades, useSettled() ? {} : "skip");

  if (decades.status === "loading") return null;

  return decades.status === "success" && decades.data.length > 0 ? (
    <MixShelf title="Decades" mixes={decades.data} />
  ) : (
    <p className="max-w-dialog pt-row font-sans text-md/md text-text-muted">
      Search your songs, albums, and artists. Press / anywhere to come back here.
    </p>
  );
}

function NoResults({ query, onClear }: { readonly query: string; readonly onClear: () => void }) {
  return (
    <div className="flex w-full max-w-dialog flex-col items-start gap-3 pt-row">
      <h2 className="font-sans text-xl/xl font-heavy tracking-tight text-text">
        Not in your library
      </h2>
      <p className="font-sans text-md/md text-text-muted">
        Nothing matches “{query}” here. Try another name or search category.
      </p>
      <div className="flex gap-2 pt-2">
        <Chip selected={false} onClick={onClear}>
          Clear search
        </Chip>
        <a
          href={ACCOUNT_LIBRARIES}
          className="flex h-9 items-center rounded-full border border-border px-4 font-sans text-sm/xs font-medium text-text hover:bg-surface"
        >
          Check library folders
        </a>
      </div>
    </div>
  );
}

type TopResult =
  | { readonly kind: "artist"; readonly artist: Artist }
  | { readonly kind: "album"; readonly album: Album }
  | { readonly kind: "track"; readonly track: Track };

const overlap = (name: string, query: string): number => {
  const folded = foldSearchText(name);

  return foldSearchText(query)
    .split(/\s+/)
    .filter((word) => word.length > 0 && folded.includes(word)).length;
};

const topResult = (results: SearchResults, query: string): TopResult | null => {
  const candidates: ReadonlyArray<{ readonly result: TopResult; readonly name: string }> = [
    ...results.artists
      .slice(0, 1)
      .map((artist) => ({ result: { kind: "artist", artist } as const, name: artist.name })),
    ...results.albums
      .slice(0, 1)
      .map((album) => ({ result: { kind: "album", album } as const, name: album.title })),
    ...results.tracks
      .slice(0, 1)
      .map((track) => ({ result: { kind: "track", track } as const, name: track.title })),
  ];

  let best: { readonly result: TopResult; readonly score: number } | null = null;

  for (const candidate of candidates) {
    const score = overlap(candidate.name, query);

    if (best === null || score > best.score) best = { result: candidate.result, score };
  }

  return best?.result ?? null;
};

function TopResultCard({
  result,
  results,
}: {
  readonly result: TopResult;
  readonly results: SearchResults;
}) {
  const playArtist = usePlayArtist();
  const playAlbum = usePlayAlbum();
  const playTracks = usePlayTracks();

  const card = Match.value(result).pipe(
    Match.when({ kind: "artist" }, ({ artist }) => ({
      title: artist.name,
      meta: `Artist · ${artistCount(artist)}`,
      art: <ArtistAvatar artist={artist} size="md" className="size-24" />,
      link: (
        <Link
          to="/artists/$artistId"
          params={{ artistId: artist.id }}
          aria-label={artist.name}
          className="absolute inset-0 rounded-lg"
        />
      ),
      play: () => void playArtist(artist.id),
    })),
    Match.when({ kind: "album" }, ({ album }) => ({
      title: album.title,
      meta: (
        <>
          {"Album · "}
          <ArtistCredits item={album} linkClassName="relative" />
        </>
      ),
      art: <Artwork url={album.artUrl} seed={album.id} className="size-24 rounded-md" />,
      link: (
        <Link
          to="/albums/$albumId"
          params={{ albumId: album.id }}
          aria-label={album.title}
          className="absolute inset-0 rounded-lg"
        />
      ),
      play: () => void playAlbum(album.id),
    })),
    Match.when({ kind: "track" }, ({ track }) => ({
      title: track.title,
      meta: (
        <>
          {"Song · "}
          <ArtistCredits item={track} linkClassName="relative" />
        </>
      ),
      art: <Artwork url={track.artUrl} seed={track.albumId} className="size-24 rounded-md" />,
      link: null,
      play: () => void playTracks(results.tracks, { index: 0 }),
    })),
    Match.exhaustive,
  );

  const surface = (
    <div className="relative flex h-55 flex-col justify-end gap-4 rounded-lg bg-surface p-5 hover:bg-border/60 dark:hover:bg-surface-raised">
      {card.link}
      {card.art}
      <div className="flex items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate font-sans text-xl leading-8.5 font-heavy tracking-tight text-text">
            {card.title}
          </span>
          <span className="truncate font-sans text-sm/xs text-text-muted">{card.meta}</span>
        </div>
        <button
          type="button"
          aria-label={`Play ${card.title}`}
          onClick={card.play}
          className="relative flex size-11 shrink-0 items-center justify-center rounded-full bg-text text-text-inverse outline-none hover:scale-105 focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <PlayIcon className="size-4.5 translate-x-px" fill="currentColor" strokeWidth={0} />
        </button>
      </div>
    </div>
  );

  if (result.kind === "artist")
    return <ArtistContextMenu artist={result.artist}>{surface}</ArtistContextMenu>;

  if (result.kind === "album")
    return <AlbumContextMenu album={result.album}>{surface}</AlbumContextMenu>;

  return <TrackMenu track={result.track}>{surface}</TrackMenu>;
}

function SongRow({
  track,
  tracks,
  index,
}: {
  readonly track: Track;
  readonly tracks: ReadonlyArray<Track>;
  readonly index: number;
}) {
  const player = usePlayer();
  const play = usePlayTracks();
  const current = player.track?.id === track.id;

  return (
    <TrackMenu track={track}>
      <div
        className="group/row relative flex h-13 shrink-0 items-center gap-3 rounded-sm px-2 hover:bg-surface has-[[data-popup-open]]:bg-surface data-popup-open:bg-surface"
        onDoubleClick={() => void play(tracks, { index })}
      >
        <Artwork url={track.artUrl} seed={track.albumId} className="size-row rounded-xs">
          <button
            type="button"
            aria-label={`Play ${track.title}`}
            onClick={() => void play(tracks, { index })}
            className={cn(
              "absolute inset-0 flex items-center justify-center bg-dark-canvas/30 text-dark-text outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              current
                ? "bg-dark-canvas/35"
                : "pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
            )}
          >
            {current ? (
              <PlayingBars />
            ) : (
              <PlayIcon className="size-4" fill="currentColor" strokeWidth={0} />
            )}
          </button>
        </Artwork>
        <span className="flex min-w-0 grow flex-col gap-px">
          <span
            className={cn("truncate font-sans text-base/sm text-text", current && "font-semibold")}
          >
            {track.title}
          </span>
          <span className="truncate font-sans text-sm/xs text-text-muted">
            <ArtistCredits item={track} /> · {track.album}
          </span>
        </span>
        <span className="font-mono text-sm/xs text-text-muted group-hover/row:hidden pointer-coarse:hidden">
          {formatDuration(track.durationMs)}
        </span>
        <TrackMenu
          track={track}
          className="hidden group-hover/row:flex data-popup-open:flex pointer-coarse:flex"
        />
      </div>
    </TrackMenu>
  );
}

function SearchResultsView({
  results,
  query,
  scope,
}: {
  readonly results: SearchResults;
  readonly query: string;
  readonly scope: Scope;
}) {
  const top = scope === "all" ? topResult(results, query) : null;

  return (
    <div className="flex flex-col gap-8">
      {top || results.tracks.length > 0 ? (
        <div className="flex flex-col gap-8 xl:flex-row">
          {top === null ? null : (
            <section className="flex w-full shrink-0 flex-col gap-3.5 xl:w-95">
              <h2 className="font-sans text-lg/md font-semibold tracking-tight text-text">
                Top result
              </h2>
              <TopResultCard result={top} results={results} />
            </section>
          )}
          {results.tracks.length === 0 ? null : (
            <section className="flex min-w-0 grow flex-col gap-1.5">
              <h2 className="pb-2 font-sans text-lg/md font-semibold tracking-tight text-text">
                Songs
              </h2>
              {results.tracks.slice(0, scope === "all" ? 4 : undefined).map((track, index) => (
                <SongRow key={track.id} track={track} tracks={results.tracks} index={index} />
              ))}
            </section>
          )}
        </div>
      ) : null}
      {results.albums.length === 0 ? null : (
        <section className="flex flex-col gap-3.5">
          <h2 className="font-sans text-lg/md font-semibold tracking-tight text-text">Albums</h2>
          <div className="flex gap-5 overflow-x-auto pb-1">
            {results.albums.map((album) => (
              <AlbumContextMenu key={album.id} album={album}>
                <div className="relative flex w-42 shrink-0 flex-col gap-2.5">
                  <Artwork url={album.artUrl} seed={album.id} className="size-42 rounded-md" />
                  <span className="flex flex-col gap-0.5">
                    <Link
                      to="/albums/$albumId"
                      params={{ albumId: album.id }}
                      className="truncate font-sans text-base/sm font-medium text-text after:absolute after:inset-0"
                    >
                      {album.title}
                    </Link>
                    <span className="truncate font-sans text-sm/xs text-text-muted">
                      <ArtistCredits item={album} linkClassName="relative" />
                      {album.year === null ? null : ` · ${album.year}`}
                    </span>
                  </span>
                </div>
              </AlbumContextMenu>
            ))}
          </div>
        </section>
      )}
      {results.artists.length > (scope === "artists" ? 0 : 1) ? (
        <section className="flex flex-col gap-3.5">
          <h2 className="font-sans text-lg/md font-semibold tracking-tight text-text">Artists</h2>
          <div className="flex gap-5 overflow-x-auto pb-1">
            {results.artists.map((artist) => (
              <ArtistContextMenu key={artist.id} artist={artist}>
                <Link
                  to="/artists/$artistId"
                  params={{ artistId: artist.id }}
                  className="flex w-35 shrink-0 flex-col items-center gap-2.5"
                >
                  <ArtistAvatar artist={artist} size="lg" className="size-35" />
                  <span className="max-w-full truncate font-sans text-base/sm font-medium text-text">
                    {artist.name}
                  </span>
                </Link>
              </ArtistContextMenu>
            ))}
          </div>
        </section>
      ) : null}
      {scope === "all" && results.tracks.length > 4 ? (
        <section className="flex flex-col gap-1.5">
          <h2 className="pb-2 font-sans text-lg/md font-semibold tracking-tight text-text">
            More songs
          </h2>
          {results.tracks.slice(4).map((track, index) => (
            <SongRow key={track.id} track={track} tracks={results.tracks} index={index + 4} />
          ))}
        </section>
      ) : null}
    </div>
  );
}
