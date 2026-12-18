import { describe, expect, it } from "vitest";

import type { Doc, Id } from "../../convex/_generated/dataModel";
import { episodeFieldsFor, episodePatchFor, seasonPatchFor } from "../../convex/movies/catalog";

type TableName = "titles" | "seasons" | "episodes";

// SAFETY: a type predicate, not checked by the compiler. These pure unit tests read no table; the
// strings stand in for ids and never reach a Convex validator.
const isId =
  <T extends TableName>(_table: T) =>
  (value: string): value is Id<T> =>
    value.length > 0;

const idOf = <T extends TableName>(table: T, raw: string): Id<T> => {
  if (!isId(table)(raw)) throw new Error("empty id");

  return raw;
};

const existingSeason: Doc<"seasons"> = {
  _id: idOf("seasons", "season_1"),
  _creationTime: 1,
  titleId: idOf("titles", "title_1"),
  seasonNumber: 1,
  name: "Book One",
  poster: "remote:season-1",
  episodeCount: 1,
  externalIds: { tmdb: "2001", imdb: null, tvdb: null },
};

const existingEpisode: Doc<"episodes"> = {
  _id: idOf("episodes", "episode_1"),
  _creationTime: 1,
  titleId: idOf("titles", "title_1"),
  seasonId: existingSeason._id,
  seasonNumber: 1,
  episodeNumber: 1,
  name: "Pilot",
  overview: "Provider episode plot.",
  airDate: "2021-01-01",
  runtimeMs: 2_520_000,
  still: "remote:still-1",
  rating: { value: 8.4, votes: 120 },
  externalIds: { tmdb: "1001", imdb: null, tvdb: null },
  creditsHash: "credits-hash-1",
  presentFileCount: 1,
};

describe("catalog episode metadata preservation", () => {
  it("builds local fallback fields for a brand-new episode even when preserveExistingMetadata is true", () => {
    const fields = episodeFieldsFor(
      {
        seasonNumber: 1,
        episodeNumber: 1,
        name: "Pilot",
        overview: null,
        airDate: null,
        runtimeMs: null,
        still: "local:still",
        seasonName: null,
        seasonPoster: null,
        rating: null,
        externalIds: { tmdb: null, imdb: null, tvdb: null },
        seasonExternalIds: { tmdb: null, imdb: null, tvdb: null },
        preserveExistingMetadata: true,
      },
      null,
    );

    expect(fields).toEqual({
      name: "Pilot",
      overview: null,
      airDate: null,
      runtimeMs: null,
      still: "local:still",
      rating: null,
      externalIds: { tmdb: null, imdb: null, tvdb: null },
    });
  });

  it("refuses to overwrite an existing season or episode when preserveExistingMetadata is true", () => {
    const degraded = {
      seasonNumber: 1,
      episodeNumber: 1,
      name: "Alternate Filename Title",
      overview: "Degraded local fallback plot",
      airDate: "2021-02-02",
      runtimeMs: 1_000_000,
      still: "local:fallback-still",
      seasonName: "Season 1",
      seasonPoster: "local:fallback-poster",
      rating: null,
      externalIds: { tmdb: null, imdb: null, tvdb: null },
      seasonExternalIds: { tmdb: null, imdb: null, tvdb: null },
      preserveExistingMetadata: true,
    } as const;

    expect(seasonPatchFor(existingSeason, degraded)).toBeNull();
    expect(episodePatchFor(existingEpisode, degraded)).toBeNull();
  });

  it("updates an existing season and episode when preserveExistingMetadata is absent", () => {
    const fresh = {
      seasonNumber: 1,
      episodeNumber: 1,
      name: "Pilot (Updated)",
      overview: "Updated provider plot.",
      airDate: "2021-01-01",
      runtimeMs: 2_520_000,
      still: "remote:still-2",
      seasonName: "Book One: Revised",
      seasonPoster: "remote:season-2",
      rating: { value: 8.6, votes: 150 },
      externalIds: { tmdb: "1001", imdb: "tt1001", tvdb: null },
      seasonExternalIds: { tmdb: "2001", imdb: null, tvdb: "3001" },
    } as const;

    expect(seasonPatchFor(existingSeason, fresh)).toEqual({
      name: "Book One: Revised",
      poster: "remote:season-2",
      externalIds: { tmdb: "2001", imdb: null, tvdb: "3001" },
    });
    expect(episodePatchFor(existingEpisode, fresh)).toEqual({
      name: "Pilot (Updated)",
      overview: "Updated provider plot.",
      airDate: "2021-01-01",
      runtimeMs: 2_520_000,
      still: "remote:still-2",
      rating: { value: 8.6, votes: 150 },
      externalIds: { tmdb: "1001", imdb: "tt1001", tvdb: null },
    });
  });
});
