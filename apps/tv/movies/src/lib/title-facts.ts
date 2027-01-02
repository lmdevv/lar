import type { Progress, TitleCard, TitleDetail } from "@lar-media/movies-core/catalog";
import { episodeCode, facts, formatRuntime, progressLabel } from "@lar-media/movies-core/format";

/** A title's year, rating, and length in one line, without the parts the library lacks. */
export const titleFacts = (
  title: Pick<TitleCard, "kind" | "year" | "certification" | "runtimeMs">,
  seasonCount = 0,
): string =>
  facts(
    title.year,
    title.certification,
    seasonCount === 0 ? null : `${String(seasonCount)} ${seasonCount === 1 ? "season" : "seasons"}`,
    title.kind === "movie" && title.runtimeMs !== null ? formatRuntime(title.runtimeMs) : null,
  );

/** Genres a line has room for. */
const GENRES_SHOWN = 3;

/** A title's first genres in one line. */
export const genreLine = (title: Pick<TitleCard, "genres">): string =>
  title.genres.slice(0, GENRES_SHOWN).join(", ");

/** Whether playback starts partway through. */
export const canResume = (progress: Progress): boolean =>
  !progress.watched && progress.positionMs > 0;

/** What a title's Play button does: which episode it starts, and how much is left to watch. */
export const playLabel = ({
  nextEpisode,
  progress,
}: Pick<TitleDetail, "nextEpisode" | "progress">): string => {
  const resumes = nextEpisode === null ? progress : nextEpisode.progress;
  const verb = resumes !== null && canResume(resumes) ? "Resume" : "Play";

  if (nextEpisode !== null) return `${verb} ${episodeCode(nextEpisode)}`;

  return progress !== null && canResume(progress) ? facts(verb, progressLabel(progress)) : verb;
};
