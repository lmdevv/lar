import type { SourceItem } from "../source-plugin.ts";

const noIds = { tmdb: null, imdb: null, tvdb: null } as const;

/** A `SourceItem` fixture with empty ids and null episode fields; override what a test checks. */
export const sourceItem = (
  itemId: string,
  kind: SourceItem["kind"],
  paths: ReadonlyArray<string>,
  extra: Partial<SourceItem> = {},
): SourceItem => ({
  itemId,
  kind,
  name: itemId,
  paths,
  ids: noIds,
  seriesId: null,
  seasonNumber: null,
  episodeNumber: null,
  overrides: {},
  ...extra,
});
