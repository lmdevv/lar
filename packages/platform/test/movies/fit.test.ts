import { getDocumentSize } from "convex/values";
import type { WithoutSystemFields } from "convex/server";
import { describe, expect, it } from "vitest";

import { MAX_SEGMENTS } from "@lar-media/contracts/segments";

import { withChapterSegments } from "../../convex/movies/segmentStorage";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { BOUNDS, IMPORT_BOUNDS, uniqueWithin } from "../../convex/movies/bounds";
import {
  DOCUMENT_BYTES,
  SHORTEST,
  TABLE_BYTES,
  fitCollection,
  fitCredit,
  fitEpisode,
  fitGenreRow,
  fitMediaFile,
  fitPerson,
  fitProbeBeside,
  fitSeason,
  fitTitle,
  fitViewing,
} from "../../convex/movies/fit";

type Table =
  | "libraries"
  | "titles"
  | "seasons"
  | "episodes"
  | "people"
  | "videoPlaylists"
  | "collections"
  | "mediaFiles"
  | "users"
  | "imports"
  | "devices";

// SAFETY: a type predicate, not checked by the compiler. These tests read no table; the strings
// only stand in for ids, and no validator sees them.
const isId =
  <T extends Table>(_table: T) =>
  (value: string): value is Id<T> =>
    value.length > 0;

const idOf = <T extends Table>(table: T, raw: string): Id<T> => {
  if (!isId(table)(raw)) throw new Error("no id");

  return raw;
};

const libraryId = idOf("libraries", "k57libraryidforafittestxxxxxxxxx");

const NO_IDS = { tmdb: null, imdb: null, tvdb: null };

const huge = (length: number) => "Plot ".repeat(length).slice(0, length);

const title = (
  overview: string,
  genres: ReadonlyArray<string>,
): WithoutSystemFields<Doc<"titles">> => ({
  libraryId,
  kind: "movie",
  matchKey: "nfo:a very specific match key",
  name: "A Title",
  sortName: "A Title",
  sortKey: "a title",
  year: 2010,
  overview,
  tagline: null,
  genres: [...genres],
  certification: null,
  ageRating: 7,
  runtimeMs: null,
  artwork: { poster: null, backdrop: null, logo: null },
  externalIds: NO_IDS,
  matchStatus: "matched",
  presentFileCount: 1,
  episodeCount: 0,
  matchGeneration: 0,
  addedAt: 1,
  updatedAt: 1,
  searchText: "A Title 2010",
  tie: "6f1c2a3e-0b4d-4e5f-8a9b-0c1d2e3f4a5b",
});

describe("movies document bounds", () => {
  it("leave a title within its bound untouched", () => {
    const small = title("A short plot.", ["Drama"]);

    expect(fitTitle(small)).toBe(small);
  });

  it("cut an absurd overview until the title fits, keeping its identity", () => {
    const big = title(huge(600_000), ["Drama"]);
    const fitted = fitTitle(big);

    expect(getDocumentSize(fitted)).toBeLessThanOrEqual(DOCUMENT_BYTES.titles);
    expect(fitted.overview?.startsWith("Plot Plot")).toBe(true);
    expect(fitted).toMatchObject({
      libraryId,
      kind: "movie",
      matchKey: big.matchKey,
      name: "A Title",
      genres: ["Drama"],
      ageRating: 7,
    });
  });

  it("shorten a title's lists once no text can shrink", () => {
    const genres = Array.from({ length: 4000 }, (_, n) => `Genre ${n}`);
    const fitted = fitTitle(title("A short plot.", genres));

    expect(getDocumentSize(fitted)).toBeLessThanOrEqual(DOCUMENT_BYTES.titles);
    expect(fitted.genres.length).toBeGreaterThan(0);
    expect(fitted.genres).toEqual(genres.slice(0, fitted.genres.length));
  });

  it("bound episodes, people, credits, and collections the same way", () => {
    const titleId = idOf("titles", "k57titleidforafittestxxxxxxxxxxx");
    const seasonId = idOf("seasons", "k57seasonidforafittestxxxxxxxxxx");
    const personId = idOf("people", "k57personidforafittestxxxxxxxxxx");

    const episode = fitEpisode({
      titleId,
      seasonId,
      seasonNumber: 1,
      episodeNumber: 1,
      name: "Pilot",
      overview: huge(100_000),
      airDate: null,
      runtimeMs: null,
      still: null,
      presentFileCount: 1,
      rating: null,
      externalIds: NO_IDS,
    });

    const person = fitPerson({
      personKey: "name:a person",
      nameKey: "name:a person",
      name: "A Person",
      sortKey: "person a",
      externalIds: NO_IDS,
      profile: null,
      biography: huge(100_000),
      birthDate: null,
      deathDate: null,
      birthPlace: null,
      knownFor: null,
      detailsFetchedAt: null,
      updatedAt: 1,
    });

    const credit = fitCredit({
      titleId,
      episodeId: null,
      personId,
      kind: "actor",
      role: huge(10_000),
      order: 0,
    });

    const collection = fitCollection({
      name: "A Set",
      sortKey: "a set",
      sourceKey: "set:a set",
      createdAt: 1,
      updatedAt: 1,
      overview: huge(100_000),
      poster: null,
      backdrop: null,
    });

    expect(getDocumentSize(episode)).toBeLessThanOrEqual(DOCUMENT_BYTES.episodes);
    expect(getDocumentSize(person)).toBeLessThanOrEqual(DOCUMENT_BYTES.people);
    expect(getDocumentSize(credit)).toBeLessThanOrEqual(DOCUMENT_BYTES.credits);
    expect(getDocumentSize(collection)).toBeLessThanOrEqual(DOCUMENT_BYTES.collections);
    expect([episode.name, person.personKey, credit.kind, collection.sourceKey]).toEqual([
      "Pilot",
      "name:a person",
      "actor",
      "set:a set",
    ]);
  });
});

/** A character UTF-8 spends 3 bytes on in one UTF-16 code unit: the most bytes per unit. */
const WIDE = "\u20AC";

/** `length` code units of the widest text: a field at its bound, at its most bytes. */
const wide = (length: number) => WIDE.repeat(length);

const ids = {
  titleId: idOf("titles", "k57titleidforaboundtestxxxxxxxxx"),
  seasonId: idOf("seasons", "k57seasonidforaboundtestxxxxxxxx"),
  episodeId: idOf("episodes", "k57episodeidforaboundtestxxxxxxx"),
  personId: idOf("people", "k57personidforaboundtestxxxxxxxx"),
  collectionId: idOf("collections", "k57collectionidforaboundtestxxxx"),
  fileId: idOf("mediaFiles", "k57fileidforaboundtestxxxxxxxxxx"),
  userId: idOf("users", "k57useridforaboundtestxxxxxxxxxx"),
  importId: idOf("imports", "k57importidforaboundtestxxxxxxxx"),
  deviceId: idOf("devices", "k57deviceidforaboundtestxxxxxxxx"),
};

/** A tie as the writer makes it: a UUID. */
const TIE = "6f1c2a3e-0b4d-4e5f-8a9b-0c1d2e3f4a5b";

const widestIds = { tmdb: wide(BOUNDS.id), imdb: wide(BOUNDS.id), tvdb: wide(BOUNDS.id) };

/**
 * Each kind of document at the smallest a fitter can leave it while every field it never cuts is
 * at its maximum: identity fields at their bounds, free text at `SHORTEST`, lists empty, every
 * optional field present, all in the widest characters. If these fit, a fitter that cuts free
 * text to `SHORTEST` and then empties lists always reaches its target.
 */
type MoviesTable = keyof typeof TABLE_BYTES;

const MOVIES_TABLES = [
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
] as const satisfies ReadonlyArray<MoviesTable>;

/** One document of every movies table: the record is typed over them, so none is left out. */
type Floor = { readonly [Name in MoviesTable]: WithoutSystemFields<Doc<Name>> };

const floor = (text: number): Floor => {
  const free = wide(text);

  return {
    titles: {
      ...title(free, []),
      matchKey: wide(BOUNDS.key),
      name: free,
      sortName: free,
      sortKey: free,
      tagline: free,
      certification: free,
      searchText: free,
      artwork: { poster: free, backdrop: free, logo: free },
      externalIds: widestIds,
      overrides: {
        name: free,
        sortName: free,
        year: 2010,
        overview: free,
        certification: free,
        ageRating: 21,
      },
      originalName: free,
      releaseDate: free,
      status: "in-production",
      originalLanguage: free,
      studios: [],
      countries: [],
      tags: [],
      ratings: {
        tmdb: { value: 7.25, votes: 1_000_000 },
        imdb: { value: 7.25, votes: 1_000_000 },
        rottenTomatoes: 99,
        metacritic: 99,
      },
      trailer: { site: "youtube", key: wide(BOUNDS.id), name: free },
      recommendations: [],
      creditsHash: wide(BOUNDS.digest),
      collectionHash: wide(BOUNDS.digest),
      purging: true,
    },
    episodes: {
      titleId: ids.titleId,
      seasonId: ids.seasonId,
      seasonNumber: 1,
      episodeNumber: 1,
      name: free,
      overview: free,
      airDate: free,
      runtimeMs: 3_600_000,
      still: free,
      presentFileCount: 1,
      rating: { value: 7.25, votes: 1_000_000 },
      externalIds: widestIds,
      creditsHash: wide(BOUNDS.digest),
    },
    people: {
      personKey: wide(BOUNDS.key),
      nameKey: wide(BOUNDS.key),
      name: free,
      sortKey: free,
      externalIds: widestIds,
      profile: free,
      biography: free,
      birthDate: free,
      deathDate: free,
      birthPlace: free,
      knownFor: free,
      detailsFetchedAt: 1,
      detailsRequestedAt: 1,
      updatedAt: 1,
    },
    credits: {
      titleId: ids.titleId,
      episodeId: ids.episodeId,
      personId: ids.personId,
      kind: "guest-star",
      role: free,
      order: 1_000_000,
      tie: TIE,
    },
    collections: {
      name: free,
      sortKey: free,
      sourceKey: wide(BOUNDS.sourceKey),
      createdAt: 1,
      updatedAt: 1,
      overview: free,
      poster: free,
      backdrop: free,
      tie: TIE,
    },
    seasons: {
      titleId: ids.titleId,
      seasonNumber: 1_000,
      name: free,
      poster: free,
      episodeCount: 1_000_000,
      externalIds: widestIds,
    },
    mediaFiles: {
      libraryId,
      titleId: ids.titleId,
      episodeId: ids.episodeId,
      path: `/${"p".repeat(BOUNDS.pathBytes - 1)}`,
      sizeBytes: 1e12,
      mtimeMs: 1e12,
      probe: {
        container: free,
        formatName: free,
        durationMs: 1e9,
        startMs: 1e9,
        bitRate: 1e9,
        video: [],
        audio: [],
        subtitles: [],
        chapters: [],
      },
      externalSubtitles: [],
      versionName: free,
      hdr: true,
      missing: true,
      missingSince: 1e12,
      addedAt: 1e12,
      trickplay: {
        status: "ready",
        sizeBytes: 1e12,
        mtimeMs: 1e12,
        manifest: {
          version: wide(BOUNDS.digest),
          intervalMs: 1,
          tileWidth: 1,
          tileHeight: 1,
          columns: 1,
          rows: 1,
          thumbnailCount: 1,
          sheetCount: 1,
        },
      },
      sidecarDigest: wide(BOUNDS.digest),
      segmentRevision: wide(BOUNDS.segmentRevision),
      segmentVersion: 1e6,
      watchedAtMs: 1e9,
      segmentSeed: true,
      segments: Array.from({ length: MAX_SEGMENTS }, (_, i) => ({
        kind: "credits" as const,
        final: false,
        confidence: 1,
        source: "jellyfin" as const,
        startMs: i * 10_000,
        endMs: i * 10_000 + 9_000,
      })),
      importedSegments: Array.from({ length: MAX_SEGMENTS * 2 }, (_, i) => ({
        kind: "credits" as const,
        final: false,
        confidence: 0.95,
        source: "jellyfin" as const,
        startMs: i * 10_000,
        endMs: i * 10_000 + 9_000,
      })),
      suppressedSegments: Array.from({ length: BOUNDS.suppressedSegments }, (_, i) => ({
        kind: "commercial" as const,
        startMs: i * 10_000,
        endMs: i * 10_000 + 9_000,
      })),
    },
    titleGenres: {
      titleId: ids.titleId,
      libraryId,
      genre: wide(BOUNDS.genre),
      kind: "movie",
      sortKey: wide(BOUNDS.genreSortKey),
      addedAt: 1,
      year: 2010,
    },
    watchProgress: {
      userId: ids.userId,
      titleId: ids.titleId,
      episodeId: ids.episodeId,
      fileId: ids.fileId,
      positionMs: 1e12,
      durationMs: 1e12,
      watched: true,
      finished: true,
      completedAt: 1e12,
      updatedAt: 1e12,
      lastPlayedAt: 1e12,
      playId: wide(BOUNDS.playbackId),
      playStartedAt: 1e12,
    },
    moviePlaybackStarts: {
      userId: ids.userId,
      fileId: ids.fileId,
      playbackId: "0f1e2d3c-4b5a-4968-8776-655443322110",
      startedAt: 1e12,
    },
    viewings: {
      userId: ids.userId,
      titleId: ids.titleId,
      episodeId: ids.episodeId,
      fileId: ids.fileId,
      playbackId: wide(BOUNDS.playbackId),
      offlineAt: 1e12,
      startedAt: 1e12,
      lastAt: 1e12,
      watchedMs: 1e12,
      fromPositionMs: 1e12,
      toPositionMs: 1e12,
      durationMs: 1e12,
      session: true,
      deviceId: ids.deviceId,
      utcOffsetMinutes: -1_080,
      name: wide(BOUNDS.viewingName),
      episode: { seasonNumber: 1_000, episodeNumber: 1_000_000, name: wide(BOUNDS.viewingName) },
    },
    videoPlaylists: { name: wide(120), description: wide(500), itemCount: 2000 },
    videoPlaylistItems: {
      playlistId: idOf("videoPlaylists", "k57playlistidforaboundtestxxxxxx"),
      titleId: ids.titleId,
      episodeId: ids.episodeId,
      position: 1999,
    },
    myList: { userId: ids.userId, titleId: ids.titleId, addedAt: 1e12 },
    collectionItems: {
      collectionId: ids.collectionId,
      titleId: ids.titleId,
      position: 1e6,
      source: "metadata",
    },
    watchMarks: { userId: ids.userId, titleId: ids.titleId, generation: 1e9 },
    importPlans: {
      importId: ids.importId,
      requestedBy: ids.userId,
      plan: {
        sourceUrl: wide(IMPORT_BOUNDS.sourceUrl),
        credentials: {
          version: 1,
          nonce: wide(IMPORT_BOUNDS.sealed),
          ciphertext: wide(IMPORT_BOUNDS.sealed),
        },
        users: Array.from({ length: IMPORT_BOUNDS.users }, () => ({
          sourceUserId: wide(IMPORT_BOUNDS.sourceId),
          userId: ids.userId,
          history: "plays" as const,
        })),
        pathMappings: Array.from({ length: IMPORT_BOUNDS.pathMappings }, () => ({
          from: wide(IMPORT_BOUNDS.folder),
          to: wide(IMPORT_BOUNDS.folder),
        })),
        libraries: Array.from({ length: IMPORT_BOUNDS.libraries }, () => ({
          name: wide(IMPORT_BOUNDS.serverName),
          roots: [wide(IMPORT_BOUNDS.folder)],
          access: {
            kind: "users" as const,
            users: Array.from({ length: IMPORT_BOUNDS.users }, (_, n) => n),
          },
        })),
      },
      libraryIds: Array.from({ length: IMPORT_BOUNDS.libraryIds }, () => libraryId),
      checkpoint: { phase: "collections", unit: 1e9, cursor: 1e9 },
      imported: {
        librariesAdded: 1e9,
        watched: 1e9,
        inProgress: 1e9,
        favorites: 1e9,
        collections: 1e9,
        overrides: 1e9,
        keptLocal: 1e9,
        unmatched: 1e9,
      },
    },
  };
};

describe("a viewing's names", () => {
  it("are cut to their bound, so a viewing of the longest names fits", () => {
    const viewing = fitViewing({
      userId: ids.userId,
      titleId: ids.titleId,
      episodeId: ids.episodeId,
      fileId: ids.fileId,
      playbackId: "6f1c2a3e-0b4d-4e5f-8a9b-0c1d2e3f4a5b",
      offlineAt: null,
      startedAt: 1,
      lastAt: 2,
      watchedMs: 1,
      fromPositionMs: 0,
      toPositionMs: 1,
      durationMs: 10,
      session: false,
      deviceId: null,
      utcOffsetMinutes: 60,
      name: wide(100_000),
      episode: { seasonNumber: 1, episodeNumber: 2, name: wide(100_000) },
    });

    expect(getDocumentSize(viewing)).toBeLessThanOrEqual(DOCUMENT_BYTES.viewings);
    expect([viewing.name.length, viewing.episode?.name.length]).toEqual([
      BOUNDS.viewingName,
      BOUNDS.viewingName,
    ]);
  });
});

describe("the movies fitters reach their targets", () => {
  it("fit every table's document at its floor within its bound", () => {
    const smallest = floor(SHORTEST);

    expect([...MOVIES_TABLES].toSorted()).toEqual(Object.keys(TABLE_BYTES).toSorted());

    for (const table of MOVIES_TABLES) {
      expect({ table, fits: getDocumentSize(smallest[table]) <= TABLE_BYTES[table] }).toEqual({
        table,
        fits: true,
      });
    }
  });

  // Fitting megabytes of text takes a few seconds on a loaded machine.
  it(
    "bring documents far past every bound within them, keeping ids that fit",
    { timeout: 60_000 },
    () => {
      const absurd = floor(20_000);
      const genres = Array.from({ length: 2000 }, (_, n) => `${wide(200)} ${n}`);
      const kept = { tmdb: "603", imdb: wide(BOUNDS.id + 1), tvdb: wide(BOUNDS.id) };

      const fittedTitle = fitTitle({
        ...absurd.titles,
        externalIds: kept,
        genres,
        studios: genres,
        countries: genres,
        tags: genres,
        recommendations: [wide(BOUNDS.id + 1), "550", wide(100_000)],
        matchKey: wide(BOUNDS.key * 4),
      });

      const fitted = [
        [fittedTitle, DOCUMENT_BYTES.titles],
        [fitEpisode({ ...absurd.episodes, externalIds: kept }), DOCUMENT_BYTES.episodes],
        [fitPerson({ ...absurd.people, personKey: wide(100_000) }), DOCUMENT_BYTES.people],
        [fitCredit(absurd.credits), DOCUMENT_BYTES.credits],
        [
          fitCollection({ ...absurd.collections, sourceKey: wide(100_000) }),
          DOCUMENT_BYTES.collections,
        ],
        [
          fitGenreRow({
            titleId: ids.titleId,
            libraryId,
            genre: wide(BOUNDS.genre),
            kind: "movie",
            sortKey: wide(100_000),
            addedAt: 1,
            year: null,
          }),
          DOCUMENT_BYTES.small,
        ],
      ] as const;

      const track = { codec: wide(20_000), language: wide(20_000), title: wide(20_000) };

      const fittedFile = fitMediaFile({
        ...absurd.mediaFiles,
        probe: {
          ...absurd.mediaFiles.probe,
          container: wide(1_100_000),
          audio: Array.from({ length: 200 }, (_, index) => ({
            ...track,
            index,
            profile: null,
            channels: 2,
            channelLayout: wide(20_000),
            default: false,
            bitRate: null,
          })),
          subtitles: Array.from({ length: 200 }, (_, index) => ({
            ...track,
            index,
            kind: "text" as const,
            default: false,
            forced: false,
          })),
          chapters: Array.from({ length: 2000 }, (_, n) => ({
            startMs: n,
            endMs: n + 1,
            title: wide(2_000),
          })),
        },
        externalSubtitles: [
          { fileName: "film.en.srt", codec: "srt", language: "en", forced: false },
          {
            fileName: "x".repeat(BOUNDS.fileNameBytes + 1),
            codec: "srt",
            language: null,
            forced: false,
          },
        ],
        sidecarDigest: wide(100_000),
        segmentRevision: wide(100_000),
      });

      expect(getDocumentSize(fittedFile)).toBeLessThanOrEqual(DOCUMENT_BYTES.mediaFiles);
      expect(fittedFile.path).toBe(absurd.mediaFiles.path);
      expect(fittedFile.externalSubtitles.map((subtitle) => subtitle.fileName)).toEqual([
        "film.en.srt",
      ]);
      expect(
        getDocumentSize(fitSeason({ ...absurd.seasons, externalIds: kept })),
      ).toBeLessThanOrEqual(DOCUMENT_BYTES.seasons);

      for (const [document, bound] of fitted) {
        expect(getDocumentSize(document)).toBeLessThanOrEqual(bound);
      }

      expect(fittedTitle.externalIds).toEqual({ tmdb: "603", imdb: null, tvdb: wide(BOUNDS.id) });
      expect(fittedTitle.matchKey).toBe(uniqueWithin(wide(BOUNDS.key * 4), BOUNDS.key));
      expect(fittedTitle.recommendations).toEqual(["550"]);
    },
  );
});

/** Forty-one chapters, the last titled `last`. */
const chaptersEndingIn = (last: string) => [
  ...Array.from({ length: 40 }, (_, n) => ({
    startMs: n,
    endMs: n + 1,
    title: `Chapter ${String(n)}`,
  })),
  { startMs: 40, endMs: 41, title: last },
];

describe("chapter segments on a file", () => {
  it("keeps the credits decision even when fitting removes the credits chapter", () => {
    const { mediaFiles } = floor(1);
    const durationMs = 600_000;
    const startMs = durationMs - 40_000;

    const chapters = [
      ...Array.from({ length: 1000 }, (_, i) => ({
        title: "Scene",
        startMs: i * 500,
        endMs: (i + 1) * 500,
      })),
      { title: "Credits", startMs, endMs: durationMs },
    ];

    const row = withChapterSegments(null, {
      ...mediaFiles,
      probe: { ...mediaFiles.probe, durationMs, chapters },
    });

    const fitted = fitMediaFile(row);

    expect(fitted.probe.chapters.length).toBeLessThan(chapters.length);
    expect(fitted.segments).toMatchObject([{ kind: "credits", final: true, startMs }]);
    expect(fitted.watchedAtMs).toBe(startMs);
    expect(withChapterSegments(fitted, row)).toEqual(row);
  });

  it("withholds automatic trust in imports when a subtitle track changes", () => {
    const { mediaFiles } = floor(1);

    const file = {
      ...mediaFiles,
      segmentRevision: "checked",
      suppressedSegments: [],
      importedSegments: [
        {
          source: "plex" as const,
          kind: "credits" as const,
          startMs: 30_000,
          endMs: mediaFiles.probe.durationMs,
          confidence: 0.95,
          final: true,
        },
      ],
    };

    const edited = withChapterSegments(file, { ...file, sidecarDigest: "replaced" });

    expect(edited.segments).toMatchObject([{ kind: "credits", confidence: 0.8 }]);
    expect(edited.watchedAtMs).toBeUndefined();
    expect(edited.segmentRevision).toBeUndefined();
  });

  it("drops subtitle evidence on a sidecar edit and resets all corrections on file replacement", () => {
    const { mediaFiles } = floor(1);

    const manual = {
      kind: "intro",
      source: "manual",
      confidence: 1,
      startMs: 0,
      endMs: 9_000,
    } as const;

    const subtitle = {
      ...manual,
      kind: "recap",
      source: "subtitle",
      startMs: 10_000,
      endMs: 21_000,
    } as const;

    const imported = { ...manual, source: "plex", confidence: 0.95 } as const;

    const file = {
      ...mediaFiles,
      segmentVersion: 2,
      segments: [manual, subtitle],
      importedSegments: [imported],
    };

    const edited = withChapterSegments(file, { ...file, sidecarDigest: "changed" });

    expect(edited.segments).toEqual([manual]);
    expect(edited.importedSegments).toEqual([imported]);
    expect(edited.segmentVersion).toBe(3);
    expect(edited.suppressedSegments).toEqual(file.suppressedSegments);
    expect(edited.segmentSeed).toBe(true);

    const changed = withChapterSegments(edited, { ...edited, mtimeMs: edited.mtimeMs + 1 });

    expect(changed.segmentVersion).toBe(4);
    expect(changed.segments).toBeUndefined();
    expect(changed.importedSegments).toBeUndefined();
    expect(changed.suppressedSegments).toBeUndefined();
    expect(changed.segmentSeed).toBeUndefined();
    expect(changed.segmentRevision).toBeUndefined();
    expect(changed.watchedAtMs).toBeUndefined();
  });
});

describe("a probe read again", () => {
  it("fits beside the revision that read it, which an older file does not hold yet", () => {
    const { mediaFiles } = floor(1);

    const sized = (last: string) => ({
      ...mediaFiles,
      probe: { ...mediaFiles.probe, chapters: chaptersEndingIn(last) },
    });

    // A file read before revisions were kept, exactly at the bound: one more field passes it.
    const older = sized("x".repeat(DOCUMENT_BYTES.mediaFiles - getDocumentSize(sized(""))));

    expect(getDocumentSize(older)).toBe(DOCUMENT_BYTES.mediaFiles);
    expect(getDocumentSize({ ...older, probeRevision: 2 })).toBeGreaterThan(
      DOCUMENT_BYTES.mediaFiles,
    );

    const probe = fitProbeBeside(older, older.probe, 2);

    if (probe === undefined) throw new Error("The probe fits once its longest title is shortened");

    expect(getDocumentSize({ ...older, probe, probeRevision: 2 })).toBeLessThanOrEqual(
      DOCUMENT_BYTES.mediaFiles,
    );
    expect(probe.chapters).toHaveLength(41);
  });
});

describe("long keys stay unique", () => {
  it("keep a key within its maximum as it is", () => {
    expect(uniqueWithin("tmdb:603", BOUNDS.key)).toBe("tmdb:603");
    expect(uniqueWithin(wide(BOUNDS.key), BOUNDS.key)).toBe(wide(BOUNDS.key));
  });

  it("map long keys that differ only at the end to different keys, the same one each time", () => {
    const shared = wide(10_000);
    const [left, right] = [`${shared}A`, `${shared}B`].map((key) => uniqueWithin(key, BOUNDS.key));

    expect(left).not.toBe(right);
    expect(uniqueWithin(`${shared}A`, BOUNDS.key)).toBe(left);

    for (const key of [left, right]) {
      expect(key?.length).toBeLessThanOrEqual(BOUNDS.key);
      expect(key?.startsWith(shared.slice(0, BOUNDS.key - 65))).toBe(true);
      expect(key).toMatch(/#[0-9a-f]{64}$/u);
    }

    expect(uniqueWithin(`${shared}A`, BOUNDS.digest).length).toBeLessThanOrEqual(BOUNDS.digest);
  });
});
