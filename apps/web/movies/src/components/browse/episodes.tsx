import type { EpisodeFacts, Progress, Season, SeasonEpisode, TitleDetail } from "@/lib/catalog";
import { useRender } from "@base-ui/react/use-render";
import { allOfSeason, openingSeason, seasonPageArgs } from "@lar-media/contracts/opening-season";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { EpisodeRow } from "@lar-media/ui/components/media-card";
import { ProgressBar } from "@lar-media/ui/components/progress-bar";
import { useAllPages } from "@lar-media/ui/lib/pages";
import type { Paged } from "@lar-media/ui/lib/pages";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { artworkUrl } from "@/lib/artwork";
import {
  episodeRuntimeFacts,
  facts,
  formatRuntime,
  plural,
  progressFraction,
  progressLabel,
} from "@/lib/format";
import { creditLines, formatDate } from "@/lib/metadata";

import { SelectMenu } from "./select-menu";
import { EpisodeMenu } from "./title-menu";

const NO_EPISODES: ReadonlyArray<SeasonEpisode> = [];

const episodeNotes = (episode: EpisodeFacts, progress: Progress | null): string | undefined => {
  const parts = facts(
    episode.rating === null ? null : `★ ${episode.rating.toFixed(1)}`,
    episode.available ? null : "File missing",
    progressLabel(progress),
  );

  return parts === "" ? undefined : parts;
};

const episodeWhen = (episode: EpisodeFacts): string | undefined => {
  const parts = facts(
    episode.airDate === null ? null : formatDate(episode.airDate),
    episode.runtimeMs === null ? null : formatRuntime(episode.runtimeMs),
  );

  return parts === "" ? undefined : parts;
};

const episodeCredits = (episode: EpisodeFacts): string | undefined => {
  const lines = creditLines(episode.credits, ["guest-star", "director", "writer"]).map(
    (line) => `${line.heading} ${line.people.map((person) => person.name).join(", ")}`,
  );

  return lines.length === 0 ? undefined : lines.join(" · ");
};

/** Loads a season again after it failed, or the pages after the rows it loaded; null otherwise. */
export const retryOf = (episodes: Paged<unknown, unknown>): (() => void) | null => {
  if (episodes.status === "failed") return episodes.retry;

  return episodes.status === "ready" && episodes.next.kind === "failed"
    ? episodes.next.retry
    : null;
};

/** Says the season's episodes, or some of them, didn't load, and offers to try again. */
function EpisodesFailed({ retry }: { readonly retry: () => void }) {
  return (
    <div role="alert" className="flex items-center gap-4 text-label/label text-text-muted">
      Episodes didn't load
      <Button variant="secondary" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

/**
 * The episodes section of a show's page: the season picker, then the season's episodes, each drawn
 * by `children`. The page that holds it reads the season it shows, so a member's page and a
 * guest's each read it their own way.
 *
 * @param rows - The season's episodes, or null while they load.
 * @param retry - Loads the season's episodes again after they, or the pages after `rows`, failed.
 * @param summary - What sits across from the picker, such as `3 of 8 watched`.
 * @param children - Draws one episode's row, as an {@link EpisodeItem}.
 */
export function Episodes<Row extends EpisodeFacts>({
  seasons,
  seasonNumber,
  onSeason,
  phone,
  rows,
  retry,
  summary,
  children,
}: {
  readonly seasons: ReadonlyArray<Season>;
  readonly seasonNumber: number;
  readonly onSeason: (seasonNumber: number) => void;
  readonly phone: boolean;
  readonly rows: ReadonlyArray<Row> | null;
  readonly retry: (() => void) | null;
  readonly summary?: string | undefined;
  readonly children: (episode: Row) => ReactNode;
}) {
  const season = seasons.find((candidate) => candidate.seasonNumber === seasonNumber);

  const picker = (
    <SeasonPicker
      seasons={seasons}
      season={season}
      seasonNumber={seasonNumber}
      phone={phone}
      onChange={onSeason}
    />
  );

  const aside =
    summary === undefined ? null : <p className="text-label/label text-text-muted">{summary}</p>;

  if (phone) {
    return (
      <section aria-label="Episodes" className="flex flex-col">
        <div className="flex items-center justify-between px-5 pt-5 pb-2">
          {picker}
          {aside}
        </div>
        <ol className="flex flex-col gap-4 px-4 pt-2">
          {(rows ?? []).map((episode) => (
            <li key={episode.id}>{children(episode)}</li>
          ))}
        </ol>
        {retry === null ? null : (
          <div className="px-5 pt-4">
            <EpisodesFailed retry={retry} />
          </div>
        )}
      </section>
    );
  }

  return (
    <section aria-label="Episodes" className="w-full px-16 pt-2 pb-20">
      <div className="mx-auto flex max-w-content flex-col gap-6">
        <div className="flex items-end gap-8 border-b border-hairline">
          <div className="flex flex-col gap-3">
            <h2 className="text-body/label font-bold text-text">Episodes</h2>
            <span aria-hidden className="h-0.75 bg-accent" />
          </div>
        </div>
        <div className="flex items-center justify-between">
          {seasons.length === 0 ? <span /> : picker}
          {aside}
        </div>
        <ol className="flex flex-col gap-2">
          {rows === null
            ? Array.from({ length: Math.min(season?.episodeCount ?? 4, 6) }, (_, index) => (
                <EpisodeSkeleton key={index} />
              ))
            : rows.map((episode) => <li key={episode.id}>{children(episode)}</li>)}
        </ol>
        {retry === null ? null : <EpisodesFailed retry={retry} />}
      </div>
    </section>
  );
}

/** The season the server opens a show's episodes on, by the rule both share. */
const openingSeasonOf = (show: TitleDetail): number =>
  openingSeason({
    nextSeason: show.nextEpisode?.seasonNumber ?? null,
    seasons: show.seasons.map((season) => season.seasonNumber),
  }) ?? 1;

/**
 * A member's episodes of a show, with their progress and links to play each. Starts on the season
 * of the next episode, else the first regular season, and stays on the season it opened on.
 */
export function MemberEpisodes({
  show,
  phone,
}: {
  readonly show: TitleDetail;
  readonly phone: boolean;
}) {
  const platform = usePlatform();
  const opening = openingSeasonOf(show);
  const [openedOn] = useState(opening);
  const [seasonNumber, setSeasonNumber] = useState(openedOn);
  const [named, setNamed] = useState(false);
  // Only the season the list opened on reads the held page: a season the person picked stays
  // named, so its loaded pages stay when the opening season moves onto it.
  const held = !named && seasonNumber === openedOn;

  const episodes = useAllPages(platform.movies.titles.episodes, (paginationOpts) =>
    seasonPageArgs(show.id, seasonNumber, held, paginationOpts),
  );

  const ofSeason = episodes.status === "ready" && allOfSeason(episodes.rows, seasonNumber);

  // The held page moved to another season before the title said so: ask for this one by number.
  if (held && episodes.status === "ready" && !ofSeason) setNamed(true);

  const list = ofSeason ? episodes.rows : NO_EPISODES;
  const watched = list.filter((episode) => episode.progress?.watched === true).length;
  const nextId = show.nextEpisode?.id;

  return (
    <Episodes
      seasons={show.seasons}
      seasonNumber={seasonNumber}
      onSeason={setSeasonNumber}
      phone={phone}
      rows={episodes.status === "loading" ? null : list}
      retry={retryOf(episodes)}
      summary={ofSeason && list.length > 0 ? `${watched} of ${list.length} watched` : undefined}
    >
      {(episode) => (
        <EpisodeMenu show={show} episode={episode}>
          <EpisodeItem
            episode={episode}
            progress={episode.progress}
            phone={phone}
            next={episode.id === nextId}
            render={
              <Link
                to="/watch/$titleId"
                params={{ titleId: show.id }}
                search={{ episodeId: episode.id }}
              />
            }
          />
        </EpisodeMenu>
      )}
    </Episodes>
  );
}

function SeasonPicker({
  seasons,
  season,
  seasonNumber,
  phone,
  onChange,
}: {
  readonly seasons: ReadonlyArray<Season>;
  readonly season: Season | undefined;
  readonly seasonNumber: number;
  readonly phone: boolean;
  readonly onChange: (seasonNumber: number) => void;
}) {
  const options = seasons.map((candidate) => ({
    value: String(candidate.seasonNumber),
    label: candidate.name,
    detail: plural(candidate.episodeCount, "episode", "episodes"),
  }));

  return (
    <SelectMenu
      label="Season"
      value={String(seasonNumber)}
      options={options}
      onChange={(value) => onChange(Number(value))}
      className={
        phone
          ? "gap-1.5 text-heading/heading font-bold tracking-tight"
          : "h-10 gap-3 border border-hairline bg-surface-raised pr-3.5 pl-4"
      }
    >
      <span className={phone ? undefined : "text-body/label font-semibold"}>
        {season?.name ?? `Season ${seasonNumber}`}
      </span>
      {phone || season === undefined ? null : (
        <span className="text-label/label text-text-muted">
          {plural(season.episodeCount, "episode", "episodes")}
        </span>
      )}
      <ChevronDownIcon className="size-4" strokeWidth={phone ? 2 : 1.75} aria-hidden />
    </SelectMenu>
  );
}

function EpisodeSkeleton() {
  return (
    <li aria-hidden className="flex items-center gap-6 p-4">
      <span className="w-7" />
      <span className="aspect-video w-44 rounded-poster bg-text/5" />
      <span className="flex grow flex-col gap-2">
        <span className="h-4 w-48 rounded-bar bg-text/6" />
        <span className="h-3 w-96 rounded-bar bg-text/5" />
      </span>
    </li>
  );
}

/**
 * One episode's row in {@link Episodes}, drawn as `render`: a link to the player on a member's page,
 * a button that plays it on a guest's.
 *
 * @param progress - The viewer's progress through the episode; null without any.
 * @param next - Marks the episode a member's Play button starts.
 * @param render - The element the row is, without children.
 */
export function EpisodeItem({
  episode,
  progress,
  phone,
  next,
  render,
}: {
  readonly episode: EpisodeFacts;
  readonly progress: Progress | null;
  readonly phone: boolean;
  readonly next: boolean;
  readonly render: ReactElement;
}) {
  return phone ? (
    <PhoneEpisode episode={episode} progress={progress} render={render} />
  ) : (
    <EpisodeRow
      number={episode.episodeNumber}
      title={episode.name}
      runtime={episodeWhen(episode)}
      synopsis={episode.overview ?? undefined}
      credits={episodeCredits(episode)}
      facts={episodeNotes(episode, progress)}
      image={artworkUrl(episode.still, "card")}
      progress={progressFraction(progress) ?? undefined}
      aria-current={next ? "true" : undefined}
      className={cn(
        "max-w-none gap-6 bg-transparent hover:bg-text/6",
        next && "bg-surface-raised hover:bg-surface-raised",
        !episode.available && "opacity-(--opacity-muted)",
      )}
      render={render}
    />
  );
}

function PhoneEpisode({
  episode,
  progress,
  render,
}: {
  readonly episode: EpisodeFacts;
  readonly progress: Progress | null;
  readonly render: ReactElement;
}) {
  const fraction = progressFraction(progress);
  const still = artworkUrl(episode.still, "card");

  return useRender({
    render,
    props: {
      className: "flex w-full items-center gap-3 rounded-control text-left",
      children: (
        <>
          <span
            className="relative flex aspect-video w-33 shrink-0 items-end overflow-hidden rounded-control bg-surface-raised bg-cover bg-center"
            style={still === undefined ? undefined : { backgroundImage: `url("${still}")` }}
          >
            {fraction === null ? null : <ProgressBar value={fraction} className="h-0.75" />}
          </span>
          <span className="flex min-w-0 grow basis-0 flex-col gap-0.75">
            <span className="truncate text-body/5 font-semibold text-text">
              {episode.episodeNumber}. {episode.name}
            </span>
            <span className="text-label/label text-text-muted">
              {episodeRuntimeFacts({ ...episode, progress })}
            </span>
          </span>
        </>
      ),
    },
  });
}
