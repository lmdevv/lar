import { describe, expect, it } from "vitest";

import { asArtistId, asPlaylistId, asUserId } from "@lar-media/music-core/models";
import type { Playlist } from "@lar-media/music-core/models";
import { previewCardOf } from "./row-preview";
import { albumOf, artistOf } from "@lar-media/music-core/test-fixtures";

const playlistOf = (overrides: Partial<Playlist> = {}): Playlist => ({
  id: asPlaylistId("pl-1"),
  name: "Late Night",
  description: null,
  trackCount: 14,
  durationMs: 3_000_000,
  artUrls: ["/music/art/pl-1"],
  updatedAt: 0,
  owner: null,
  visibility: "private",
  sharedWithPeople: false,
  access: "owner",
  ...overrides,
});

describe("previewCardOf", () => {
  it("builds a square card with artist credits and year for an album", () => {
    const album = {
      ...albumOf("Mezzanine", "Massive Attack", 1998),
      credits: [
        { artistId: asArtistId("ar-1"), name: "Massive Attack" },
        { artistId: asArtistId("ar-2"), name: "Horace Andy" },
      ],
    };

    expect(previewCardOf({ kind: "album", album })).toEqual({
      title: "Mezzanine",
      subtitle: "Massive Attack & Horace Andy · 1998",
      artUrl: "/music/art/Mezzanine",
      recyclingKey: album.id,
      crop: "square",
    });
  });

  it("omits the year separator for an album with no year", () => {
    const album = albumOf("Untitled", "Burial", null);

    expect(previewCardOf({ kind: "album", album })).toEqual({
      title: "Untitled",
      subtitle: "Burial",
      artUrl: "/music/art/Untitled",
      recyclingKey: album.id,
      crop: "square",
    });
  });

  it("builds a circular card for an artist", () => {
    const artist = { ...artistOf("Feid", 5), artUrl: "/music/art/feid" };

    expect(previewCardOf({ kind: "artist", artist })).toEqual({
      title: "Feid",
      subtitle: "Artist",
      artUrl: "/music/art/feid",
      recyclingKey: artist.id,
      crop: "circle",
    });
  });

  it("builds a square card with ownership summary and cover for a playlist", () => {
    const own = playlistOf();

    expect(previewCardOf({ kind: "playlist", playlist: own, sharedByName: false })).toEqual({
      title: "Late Night",
      subtitle: "14 songs · Only you",
      artUrl: "/music/art/pl-1",
      recyclingKey: own.id,
      crop: "square",
    });

    const shared = playlistOf({
      id: asPlaylistId("pl-2"),
      name: "Road Trip",
      trackCount: 0,
      artUrls: [],
      access: "collaborator",
      owner: { id: asUserId("u-1"), name: "Sam" },
    });

    expect(previewCardOf({ kind: "playlist", playlist: shared, sharedByName: true })).toEqual({
      title: "Road Trip",
      subtitle: "No songs yet · Sam · Collaborator",
      artUrl: null,
      recyclingKey: shared.id,
      crop: "square",
    });
  });
});
