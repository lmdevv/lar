import { describe, expect, it } from "vitest";

import { KINDS, kindDef } from "../../convex/core/jobs/kinds";

describe("movies job kinds", () => {
  it("run each kind in its ADR 0014 pool", () => {
    const pools = Object.fromEntries(
      KINDS.filter((def) => !def.kind.startsWith("probe.")).map((def) => [def.kind, def.pool]),
    );

    expect(pools).toEqual({
      "movies.scan": "movies",
      "movies.metadata": "movies",
      "movies.person": "movies",
      "movies.trickplay": "movies.background",
      "movies.segments": "movies.background",
      "movies.subtitles": "movies.subtitles",
      "movies.import.jellyfin": "movies.import",
      "movies.import.plex": "movies.import",
      "music.scan": "music",
      "music.lyrics": "music.background",
      "music.artistArtwork": "music.artwork",
      "server.backup": "server",
    });
  });

  it("collapse a second job only for the same title and match, person, or file as it is now", () => {
    const payloads = [
      { kind: "movies.metadata", titleId: "t", match: null, revision: 1, generation: 0 },
      { kind: "movies.metadata", titleId: "t", match: null, revision: 2, generation: 0 },
      {
        kind: "movies.metadata",
        titleId: "t",
        match: { provider: "tmdb", providerId: "603" },
        revision: 1,
        generation: 0,
      },
      { kind: "movies.person", personId: "p", revision: 1 },
      { kind: "movies.person", personId: "p", revision: 2 },
      { kind: "movies.trickplay", fileId: "f", revision: "10:1" },
      { kind: "movies.trickplay", fileId: "f", revision: "20:2" },
      { kind: "movies.segments", fileId: "f", revision: "r1" },
      { kind: "movies.segments", fileId: "f", revision: "r2" },
      { kind: "movies.subtitles", fileId: "f", trackId: "d1", revision: "10:1" },
      { kind: "movies.subtitles", fileId: "f", trackId: "d2", revision: "10:1" },
      { kind: "movies.import.jellyfin", source: "jellyfin", serverId: "den" },
      { kind: "movies.import.plex", source: "plex", serverId: "den" },
      { kind: "music.artistArtwork", artistId: "a", revision: "rev1" },
      { kind: "music.artistArtwork", artistId: "a", revision: "rev2" },
      { kind: "server.backup", trigger: "manual" },
    ] as const;

    expect(payloads.map((payload) => kindDef(payload.kind).dedupeKey(payload))).toEqual([
      "movies.metadata:t:1:0:refresh",
      "movies.metadata:t:2:0:refresh",
      "movies.metadata:t:1:0:tmdb:603",
      "movies.person:p:1",
      "movies.person:p:2",
      "movies.trickplay:f:10:1",
      "movies.trickplay:f:20:2",
      "movies.segments:f:r1",
      "movies.segments:f:r2",
      "movies.subtitles:f:d1:10:1",
      "movies.subtitles:f:d2:10:1",
      "movies.import.jellyfin:den",
      "movies.import.plex:den",
      "music.artistArtwork:a:rev1",
      "music.artistArtwork:a:rev2",
      "server.backup:server",
    ]);
  });
});
