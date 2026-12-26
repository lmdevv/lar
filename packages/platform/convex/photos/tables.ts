/**
 * Every table owned by the photos domain (`photos/schema.ts` and the `media/photos-writer` rule).
 * Kept free of imports so both Convex and the oxlint plugin read the same list.
 */
export const PHOTOS_TABLE_NAMES = [
  "photoVaults",
  "photos",
  "photoMonths",
  "photoFavorites",
  "photoUploads",
  "photoAlbums",
  "photoAlbumDetails",
  "photoAlbumItems",
  "photoGarbage",
  "photoTrash",
  "photoDisk",
] as const;

export type PhotosTableName = (typeof PHOTOS_TABLE_NAMES)[number];
