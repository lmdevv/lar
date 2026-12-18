/**
 * Every table owned by the movies domain (`movies/schema.ts` and the `media/movies-writer` rule).
 * Kept free of imports so both Convex and the oxlint plugin read the same list.
 */
export const MOVIES_TABLE_NAMES = [
  "videoPlaylists",
  "videoPlaylistItems",
  "titles",
  "titleGenres",
  "seasons",
  "episodes",
  "people",
  "credits",
  "mediaFiles",
  "collections",
  "collectionItems",
  "watchProgress",
  "moviePlaybackStarts",
  "viewings",
  "myList",
  "watchMarks",
  "importPlans",
] as const;

export type MoviesTableName = (typeof MOVIES_TABLE_NAMES)[number];
