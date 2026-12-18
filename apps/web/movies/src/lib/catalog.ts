import type { Following } from "@lar-media/sdk/react/video-playlist";
import type { PlatformSdk } from "@lar-media/sdk/promise";
import type { PageOpts } from "@lar-media/ui/lib/pages";
import { Brand } from "effect";

type Result<Method> = Method extends (...args: never) => Promise<infer A> ? A : never;

type RowOf<Method> =
  Result<Method> extends { readonly page: ReadonlyArray<infer Row> } ? Row : never;

type Movies = PlatformSdk["movies"];

/** A movie or a show in a row, a grid, or a search result. */
export type TitleCard = RowOf<Movies["titles"]["list"]>;

/** A movie or show with its seasons, versions, credits, and your progress and list. */
export type TitleDetail = Result<Movies["titles"]["get"]>;

export type Home = Result<Movies["titles"]["home"]>;

/** What Home's billboard shows of its featured title beyond the title's card. */
export type FeaturedDetail = NonNullable<Home["featuredDetail"]>;

/** What Home's billboard shows of a title, from the title's page when Home did not send it. */
export const featuredDetailOf = (detail: TitleDetail): FeaturedDetail => ({
  id: detail.id,
  overview: detail.overview,
  seasonCount: detail.seasons.length,
  version: detail.versions[0] ?? null,
  progress: detail.progress,
  nextEpisode: detail.nextEpisode,
  inMyList: detail.inMyList,
});

export type TitleKind = TitleCard["kind"];

export type TitleSort = NonNullable<Parameters<Movies["titles"]["list"]>[0]["sort"]>;

/** A shared item as a guest's page shows it: its title's facts, its episode, and what may play. */
export type PlaybackDetail = Result<Movies["playback"]["get"]>;

/**
 * What anyone who may see a title may see of it: what a member's page and a guest's page both
 * draw. A {@link TitleDetail} holds all of it.
 */
export type TitleFacts = Omit<PlaybackDetail, "episode" | "versions">;

/** A season as a title's facts list it. */
export type Season = TitleFacts["seasons"][number];

/** An episode with your progress. */
export type Episode = NonNullable<TitleDetail["nextEpisode"]>;

/** What anyone who may see an episode may see of it, with its credits and without progress. */
export type EpisodeFacts = RowOf<Movies["playback"]["episodes"]>;

/** An episode as a season's list shows it, with its credits and your progress. */
export type SeasonEpisode = RowOf<Movies["titles"]["episodes"]>;

export type Credit = TitleFacts["cast"][number];

export type CreditKind = Credit["kind"];

export type ExternalIds = TitleFacts["externalIds"];

export type Ratings = TitleFacts["ratings"];

export type ShowStatus = NonNullable<TitleFacts["status"]>;

export type Trailer = NonNullable<TitleFacts["trailer"]>;

/** A movie's file on disk with its probe. */
export type MediaFile = TitleDetail["files"][number];

export type AudioStream = MediaFile["probe"]["audio"][number];

/** A version on disk of a movie or an episode. */
export type MediaVersion = Result<Movies["titles"]["versions"]>[number];

export type Progress = NonNullable<TitleDetail["progress"]>;

export type ContinueWatchingItem = Result<Movies["history"]["continueWatching"]>[number];

export type PersonCard = Result<Movies["people"]["search"]>[number];

export type PersonDetail = Result<Movies["people"]["get"]>;

export type Collection = Result<Movies["collections"]["get"]>;

export type TitleId = TitleCard["id"];

export type EpisodeId = Episode["id"];

export type MediaFileId = MediaFile["id"];

export type PersonId = PersonDetail["id"];

export type CollectionId = Collection["id"];

/**
 * IDs read from a route's path. They are not checked here: the core checks every ID it is sent, so
 * a mistyped one fails the page's query.
 */
export const asTitleId = Brand.nominal<TitleId>();

export const asPersonId = Brand.nominal<PersonId>();

export const asCollectionId = Brand.nominal<CollectionId>();

/**
 * The arguments of each page of the collections, shared by the Collections page, Home's
 * Collections row, and their routes' loaders, so all of them follow one subscription.
 */
export const collectionsPage = (paginationOpts: PageOpts) => ({ paginationOpts });

/** Start this occurrence from the beginning, clearing any episode or version from the previous item. */
export const playlistSearch = (playlistItem: Following["itemId"], episodeId: EpisodeId | null) => {
  const search = { playlistItem, start: "0" } as const;

  return episodeId === null ? search : { ...search, episodeId };
};
