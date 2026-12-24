import type { EpisodeFacts, Progress, Season, SeasonEpisode, TitleDetail } from "@/lib/catalog";
import { allOfSeason, openingSeason, seasonPageArgs } from "@lar-media/contracts/opening-season";
import { usePlatform } from "@lar-media/sdk/react";
import { Button } from "@lar-media/ui/components/button";
import { EpisodeRow } from "@lar-media/ui/components/media-card";
import { retryOf, useAllPages } from "@lar-media/ui/lib/pages";
import { cn } from "@lar-media/ui/lib/utils";
import { Link } from "@tanstack/react-router";
import { Dialog, DialogContent } from "@lar-media/ui/components/dialog";
import { EpisodeSubtitles } from "../subtitle-search";
import { CaptionsIcon, ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { artworkUrl } from "@/lib/artwork";
import { facts, formatRuntime, plural, progressFraction, progressLabel } from "@/lib/format";
import { creditLines, formatDate } from "@/lib/metadata";

import { SeasonSegments } from "./season-segments";
import { SelectMenu } from "./select-menu";
import { LocalExtras } from "./local-extras";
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
  rows,
  retry,
  summary,
  actions,
  children,
}: {
  readonly seasons: ReadonlyArray<Season>;
  readonly seasonNumber: number;
  readonly onSeason: (seasonNumber: number) => void;
  readonly rows: ReadonlyArray<Row> | null;
  readonly retry: (() => void) | null;
  readonly summary?: string | undefined;
  readonly actions?: ReactNode;
  readonly children: (episode: Row) => ReactNode;
}) {
  const season = seasons.find((candidate) => candidate.seasonNumber === seasonNumber);

  const picker = (
    <SeasonPicker
      seasons={seasons}
      season={season}
      seasonNumber={seasonNumber}
      onChange={onSeason}
    />
  );

  const aside =
    summary === undefined ? null : <p className="text-label/label text-text-muted">{summary}</p>;

  return (
    <section aria-label="Episodes" className="w-full px-4 pt-2 pb-16 md:px-page-gutter md:pb-20">
      <div className="mx-auto flex max-w-content flex-col gap-6">
        <div className="flex items-end gap-8 border-b border-hairline">
          <div className="flex flex-col gap-3">
            <h2 className="text-body/label font-bold text-text">Episodes</h2>
            <span aria-hidden className="h-0.75 bg-accent" />
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3">
          {seasons.length === 0 ? <span /> : picker}
          <div className="flex flex-wrap items-center gap-3">
            {aside}
            {actions}
          </div>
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
  canEdit = false,
}: {
  readonly show: TitleDetail;
  readonly canEdit?: boolean | undefined;
}) {
  const platform = usePlatform();
  const opening = openingSeasonOf(show);
  const [selected, setSelected] = useState<SeasonEpisode | null>(null);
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
  const activeEpisode = canEdit ? selected : null;

  if (!canEdit && selected !== null) setSelected(null);

  return (
    <>
      <Episodes
        seasons={show.seasons}
        seasonNumber={seasonNumber}
        onSeason={setSeasonNumber}
        rows={episodes.status === "loading" ? null : list}
        retry={retryOf(episodes)}
        summary={ofSeason && list.length > 0 ? `${watched} of ${list.length} watched` : undefined}
        actions={
          canEdit && ofSeason && list.length > 0 ? (
            <>
              <span
                aria-hidden
                className="hidden h-4 w-px bg-hairline md:block pointer-coarse:hidden short:hidden"
              />
              <SeasonSegments titleId={show.id} seasonNumber={seasonNumber} />
            </>
          ) : null
        }
      >
        {(episode) => (
          <div
            className={cn(
              "group/episode relative flex items-center rounded-control transition-colors hover:bg-text/6",
              episode.id === nextId && "bg-surface-raised hover:bg-surface-raised",
              !episode.available && "opacity-(--opacity-muted)",
            )}
          >
            <div className="min-w-0 flex-1">
              <EpisodeMenu show={show} episode={episode}>
                <EpisodeItem
                  episode={episode}
                  progress={episode.progress}
                  next={episode.id === nextId}
                  contained
                  render={
                    <Link
                      to="/watch/$titleId"
                      params={{ titleId: show.id }}
                      search={{ episodeId: episode.id }}
                    />
                  }
                />
              </EpisodeMenu>
            </div>
            {canEdit && episode.available ? (
              <button
                type="button"
                title="Find subtitles"
                aria-label={`Find subtitles for ${episode.name}`}
                onClick={() => setSelected(episode)}
                className="mr-3 flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-control text-text-muted transition-colors hover:bg-text/10 hover:text-text sm:mr-4 [&_svg]:size-4.5"
              >
                <CaptionsIcon strokeWidth={1.75} aria-hidden />
              </button>
            ) : null}
          </div>
        )}
      </Episodes>
      <LocalExtras titleId={show.id} season={seasonNumber} />
      <Dialog
        open={activeEpisode !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <DialogContent
          headless
          title="Find subtitles"
          className="max-h-[min(78dvh,var(--spacing-subtitle-dialog))] overflow-hidden border-text/15 bg-surface/92 backdrop-blur-xl"
        >
          {activeEpisode === null ? null : (
            <EpisodeSubtitles
              titleId={show.id}
              episodeId={activeEpisode.id}
              contextLabel={`S${activeEpisode.seasonNumber}·E${activeEpisode.episodeNumber} ${activeEpisode.name}`}
              onClose={() => setSelected(null)}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function SeasonPicker({
  seasons,
  season,
  seasonNumber,
  onChange,
}: {
  readonly seasons: ReadonlyArray<Season>;
  readonly season: Season | undefined;
  readonly seasonNumber: number;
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
      className="h-10 gap-3 border border-hairline bg-surface-raised pr-3.5 pl-4"
    >
      <span className="text-body/label font-semibold">
        {season?.name ?? `Season ${seasonNumber}`}
      </span>
      {season === undefined ? null : (
        <span className="text-label/label text-text-muted">
          {plural(season.episodeCount, "episode", "episodes")}
        </span>
      )}
      <ChevronDownIcon className="size-4" strokeWidth={1.75} aria-hidden />
    </SelectMenu>
  );
}

function EpisodeSkeleton() {
  return (
    <li aria-hidden className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:gap-6 sm:p-4">
      <span className="hidden w-7 shrink-0 sm:inline" />
      <span className="aspect-video w-full shrink-0 rounded-poster bg-text/5 sm:w-44" />
      <span className="flex grow flex-col gap-2">
        <span className="h-4 w-48 rounded-bar bg-text/6" />
        <span className="h-3 w-full max-w-96 rounded-bar bg-text/5" />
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
  next,
  contained = false,
  render,
}: {
  readonly episode: EpisodeFacts;
  readonly progress: Progress | null;
  readonly next: boolean;
  /** When true, the surrounding row owns the hover background and unavailable opacity. */
  readonly contained?: boolean | undefined;
  readonly render: ReactElement;
}) {
  return (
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
        "max-w-none gap-4 bg-transparent sm:gap-6",
        contained ? "hover:bg-transparent" : "hover:bg-text/6",
        !contained && next && "bg-surface-raised hover:bg-surface-raised",
        !contained && !episode.available && "opacity-(--opacity-muted)",
      )}
      render={render}
    />
  );
}
