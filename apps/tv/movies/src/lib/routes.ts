import type { EpisodeId, MediaFileId, TitleId } from "@lar-media/movies-core/catalog";

/** Parameters accepted by the `/watch/[titleId]` route. */
export interface TvWatchParams {
  readonly titleId: TitleId;
  readonly episodeId?: EpisodeId | undefined;
  readonly mediaFileId?: MediaFileId | undefined;
  readonly fromStart?: boolean | undefined;
}

/** Builds the route path to a title detail screen. */
export const titleRoute = (titleId: TitleId): `/title/${string}` =>
  `/title/${encodeURIComponent(titleId)}`;

/** Builds the route path and query string to open video playback on TV. */
export const watchRoute = (params: TvWatchParams): `/watch/${string}` => {
  const search = new URLSearchParams();

  if (params.episodeId !== undefined) search.set("episodeId", params.episodeId);

  if (params.mediaFileId !== undefined) search.set("mediaFileId", params.mediaFileId);

  if (params.fromStart === true) search.set("fromStart", "1");

  const query = search.toString();

  return `/watch/${encodeURIComponent(params.titleId)}${query === "" ? "" : `?${query}`}`;
};
