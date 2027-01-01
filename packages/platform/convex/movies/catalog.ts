import { compareValues } from "convex/values";
import type { Infer, Value } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import type { JobCtx } from "../core/jobs/store";
import { BOUNDS } from "./bounds";
import { addWork, work } from "./budget";
import { fitEpisode, fitTitle } from "./fit";
import {
  insertEpisode,
  insertMediaFile,
  insertSeason,
  insertTitle,
  insertTitleGenre,
  patchEpisode,
  patchMediaFile,
  patchMediaFileProbe,
  patchSeason,
  replaceMediaFile,
  patchTitle,
  patchTitleGenre,
} from "./write";
import type { Work } from "./budget";
import { nothingMoved } from "./totals";
import type { Moved } from "./totals";
import { queueSegmentAnalysis } from "./segmentState";
import { queueDownloadTimings } from "./subtitleState";
import { withChapterSegments } from "./segmentStorage";
import { forgetTrickplay, queueTrickplay } from "./trickplayState";
import type {
  reprobedFile,
  scannedExtra,
  scannedEpisode,
  scannedItem,
  scannedTitle,
  upsertedFile,
} from "./validators";

type Db = MutationCtx["db"];

type ScannedTitle = Infer<typeof scannedTitle>;

type ExternalIds = Doc<"titles">["externalIds"];

export const NO_EXTERNAL_IDS: ExternalIds = { tmdb: null, imdb: null, tvdb: null };

/** Most studios, countries, or recommendations a title keeps. */
const TITLE_LIST_LIMIT = 20;

/**
 * Most distinct genres a title keeps, far above any real file: a title keeps every NFO `<genre>` up
 * to here (ADR 0024). It exists only so one title's worst case always fits one call's budget, since
 * each genre is a `titleGenres` row; a title with more keeps its first 256 and the batch goes on.
 */
const GENRES_HARD_MAX = 256;

/** Most keywords a title keeps. */
const TITLE_TAG_LIMIT = 40;

/** The shape of a YouTube video id. */
const YOUTUBE_KEY = /^[\w-]{6,20}$/u;

/**
 * Whether any of `fields` differs from the same key of `doc`, compared as Convex compares values.
 * A write that changes nothing still costs a document write and wakes every query that read the
 * row, so a rescan checks first.
 */
const changesAny = (
  doc: Readonly<Record<string, Value | undefined>>,
  fields: Readonly<Record<string, Value | undefined>>,
): boolean =>
  Object.entries(fields).some(([key, value]) => {
    const stored = doc[key];

    return stored === undefined || value === undefined
      ? stored !== value
      : compareValues(stored, value) !== 0;
  });

interface Named {
  readonly name: string;
  readonly sortName: string;
  readonly year: number | null;
  readonly overrides?: { readonly name?: string; readonly sortName?: string } | undefined;
}

const searchTextOf = (title: Named): string =>
  [
    title.overrides?.name,
    title.name,
    title.sortName === title.name ? undefined : title.sortName,
    title.year,
  ]
    .filter((part) => part !== undefined && part !== null)
    .join(" ");

/**
 * The key title lists sort by: a sort name an admin set wins over the scanned one. A name override
 * alone leaves the order as scanned, so fixing a typo in "Teh Matrix" keeps it under M.
 */
const sortKeyOf = (title: Named): string => {
  const override = title.overrides?.sortName?.trim();

  return (override === undefined || override === "" ? title.sortName : override).toLowerCase();
};

/** A genre as rows store it and filters compare it. */
const genreKey = (genre: string): string => genre.trim().toLowerCase();

/**
 * A title's genres as it keeps them: the first `GENRES_HARD_MAX` distinct ones within their bound
 * (`bounds.ts`), in order.
 */
const keptGenres = (genres: ReadonlyArray<string>): Array<string> => {
  const seen = new Set<string>();

  return genres.filter((genre) => {
    const key = genreKey(genre);

    if (key === "" || key.length > BOUNDS.genre || seen.has(key) || seen.size >= GENRES_HARD_MAX) {
      return false;
    }

    seen.add(key);

    return true;
  });
};

/** How many genre rows a title keeps for `genres`. */
const genreRows = (genres: ReadonlyArray<string>): number => keptGenres(genres).length;

/** Makes the title's genre rows match its current genres and sort fields. */
const syncTitleGenres = async (db: Db, title: Doc<"titles">): Promise<void> => {
  // Every write of a title's genres goes through here and keeps at most GENRES_HARD_MAX rows.
  const rows = await db
    .query("titleGenres")
    .withIndex("by_title", (q) => q.eq("titleId", title._id))
    .take(GENRES_HARD_MAX);

  const wanted = new Set(keptGenres(title.genres).map(genreKey));

  const fields = {
    libraryId: title.libraryId,
    kind: title.kind,
    sortKey: title.sortKey,
    addedAt: title.addedAt,
    year: title.year,
  };

  const kept = new Set<string>();

  await Promise.all(
    rows.map(async (row) => {
      if (!wanted.has(row.genre) || kept.has(row.genre)) return db.delete(row._id);

      kept.add(row.genre);

      return changesAny(row, fields) ? patchTitleGenre(db, row._id, fields) : undefined;
    }),
  );

  await Promise.all(
    [...wanted].flatMap((genre) =>
      kept.has(genre) ? [] : [insertTitleGenre(db, { titleId: title._id, genre, ...fields })],
    ),
  );
};

/**
 * The key a title takes once the purge starts deleting it: its own id, which no scanned key can
 * be, so no scan or metadata job finds it by its old key again (ADR 0024).
 */
export const purgingKey = (titleId: Id<"titles">): string => `purging:${titleId}`;

const checkedTrailer = (value: ScannedTitle["trailer"]) =>
  value === undefined || value === null || YOUTUBE_KEY.test(value.key) ? value : null;

type RichMetadata = Partial<
  Pick<
    Doc<"titles">,
    | "originalName"
    | "releaseDate"
    | "status"
    | "originalLanguage"
    | "studios"
    | "countries"
    | "tags"
    | "ratings"
    | "trailer"
    | "recommendations"
  >
>;

const richMetadata = (scanned: ScannedTitle): RichMetadata => {
  const rich: RichMetadata = {};
  const checked = checkedTrailer(scanned.trailer);

  if (scanned.originalName !== undefined) rich.originalName = scanned.originalName;

  if (scanned.releaseDate !== undefined) rich.releaseDate = scanned.releaseDate;

  if (scanned.status !== undefined) rich.status = scanned.status;

  if (scanned.originalLanguage !== undefined) rich.originalLanguage = scanned.originalLanguage;

  if (scanned.studios !== undefined) rich.studios = scanned.studios.slice(0, TITLE_LIST_LIMIT);

  if (scanned.countries !== undefined) {
    rich.countries = scanned.countries.slice(0, TITLE_LIST_LIMIT);
  }

  if (scanned.tags !== undefined) rich.tags = scanned.tags.slice(0, TITLE_TAG_LIMIT);

  if (scanned.ratings !== undefined) rich.ratings = scanned.ratings;

  if (checked !== undefined) rich.trailer = checked;

  if (scanned.recommendations !== undefined) {
    rich.recommendations = scanned.recommendations.slice(0, TITLE_LIST_LIMIT);
  }

  return rich;
};

const titleMetadata = (scanned: ScannedTitle) => {
  const sortName = scanned.sortName ?? scanned.name;

  return {
    ...richMetadata(scanned),
    kind: scanned.kind,
    name: scanned.name,
    sortName,
    sortKey: sortName.toLowerCase(),
    year: scanned.year,
    overview: scanned.overview,
    tagline: scanned.tagline,
    genres: keptGenres(scanned.genres),
    certification: scanned.certification,
    ageRating: scanned.ageRating,
    runtimeMs: scanned.runtimeMs,
    artwork: scanned.artwork,
    externalIds: scanned.externalIds,
  };
};

const keepKnown = (scanned: ScannedTitle, existing: Doc<"titles">): ScannedTitle => {
  const externalIds = {
    tmdb: scanned.externalIds.tmdb ?? existing.externalIds.tmdb,
    imdb: scanned.externalIds.imdb ?? existing.externalIds.imdb,
    tvdb: scanned.externalIds.tvdb ?? existing.externalIds.tvdb,
  };

  const identified = Object.values(externalIds).some((id) => id !== null);
  const stored = existing.ratings;

  const ratings =
    scanned.ratings === undefined || stored === undefined
      ? scanned.ratings
      : {
          tmdb: scanned.ratings.tmdb ?? stored.tmdb,
          imdb: scanned.ratings.imdb ?? stored.imdb,
          rottenTomatoes: scanned.ratings.rottenTomatoes ?? stored.rottenTomatoes,
          metacritic: scanned.ratings.metacritic ?? stored.metacritic,
        };

  const kept: ScannedTitle = {
    ...scanned,
    externalIds,
    matchStatus:
      identified && existing.matchStatus !== "unmatched" ? "matched" : scanned.matchStatus,
  };

  if (ratings !== undefined) kept.ratings = ratings;

  return kept;
};

/**
 * What a scan or metadata job writes onto a stored title: the scanned fields with the ids and
 * scores it keeps, sorted and searched under the overrides an admin made.
 */
export const rescannedTitle = (scanned: ScannedTitle, existing: Doc<"titles">) => {
  const merged = keepKnown(scanned, existing);
  const metadata = titleMetadata(merged);
  const named = { ...metadata, overrides: existing.overrides };
  const source: Pick<Doc<"titles">, "sourceYear"> = {};

  if (existing.sourceYear !== undefined || existing.overrides?.year !== undefined) {
    source.sourceYear = metadata.year;
  }

  return {
    ...metadata,
    ...source,
    year: existing.overrides?.year ?? metadata.year,
    matchStatus: merged.matchStatus,
    sortKey: sortKeyOf(named),
    searchText: searchTextOf(named),
  };
};

/** Writes `fields` onto a stored title when they change it, and keeps its genre rows in step. */
export const rewriteTitle = async (
  db: Db,
  existing: Doc<"titles">,
  fields: Partial<Doc<"titles">>,
): Promise<Doc<"titles">> => {
  if (!changesAny(existing, fields)) return existing;

  const updated = await patchTitle(db, existing, { ...fields, updatedAt: Date.now() });

  await syncTitleGenres(db, updated);

  return updated;
};

type Overrides = NonNullable<Doc<"titles">["overrides"]>;

/**
 * Stores an admin's edits on a title and sorts, searches, and lists its genre rows under them.
 * Edits that change nothing write nothing. A title has at most 256 genre rows, so this stays a
 * small, bounded write.
 */
export const writeOverrides = async (
  db: Db,
  title: Doc<"titles">,
  overrides: Overrides,
): Promise<Doc<"titles">> => {
  const sourceYear = title.sourceYear === undefined ? title.year : title.sourceYear;
  const named = { ...title, year: sourceYear, overrides };

  const fields: Partial<Doc<"titles">> = {
    overrides,
    year: overrides.year ?? sourceYear,
    sortKey: sortKeyOf(named),
    searchText: searchTextOf(named),
  };

  if (title.sourceYear !== undefined || overrides.year !== undefined)
    fields.sourceYear = sourceYear;

  return rewriteTitle(db, title, fields);
};

interface Landed<Row> {
  readonly row: Row;
  readonly moved: Moved;
}

const upsertTitle = async (
  db: Db,
  libraryId: Id<"libraries">,
  scanned: ScannedTitle,
  previous: Doc<"titles"> | null,
): Promise<Landed<Doc<"titles">>> => {
  const unchanged = { moved: nothingMoved };
  const kept = previous?.purging === true ? null : previous;

  if (kept?.matchStatus === "manual") return { row: kept, ...unchanged };

  const existing =
    kept?.libraryId === libraryId && kept.matchKey === scanned.matchKey
      ? kept
      : await db
          .query("titles")
          .withIndex("by_library_match", (q) =>
            q.eq("libraryId", libraryId).eq("matchKey", scanned.matchKey),
          )
          .unique();

  if (existing !== null) {
    if (existing.matchStatus === "manual") return { row: existing, ...unchanged };

    return {
      row: await rewriteTitle(db, existing, rescannedTitle(scanned, existing)),
      ...unchanged,
    };
  }

  const now = Date.now();
  const metadata = titleMetadata(scanned);

  const fields = fitTitle({
    libraryId,
    matchKey: scanned.matchKey,
    ...metadata,
    matchStatus: scanned.matchStatus,
    presentFileCount: 0,
    episodeCount: 0,
    matchGeneration: 0,
    addedAt: now,
    updatedAt: now,
    searchText: searchTextOf(metadata),
  });

  const created = { ...(await insertTitle(db, fields)), _creationTime: now };

  await syncTitleGenres(db, created);

  return { row: created, moved: { ...nothingMoved, titles: 1 } };
};

const keepExternalIds = (
  scanned: ExternalIds | undefined,
  existing: ExternalIds | undefined,
): ExternalIds => ({
  tmdb: scanned?.tmdb ?? existing?.tmdb ?? null,
  imdb: scanned?.imdb ?? existing?.imdb ?? null,
  tvdb: scanned?.tvdb ?? existing?.tvdb ?? null,
});

/**
 * What `upsertEpisode` patches onto an existing season, or `null` when the season stays untouched
 * (including degraded season-outage fallbacks that preserve stored metadata).
 */
export const seasonPatchFor = (
  season: Doc<"seasons">,
  scanned: Infer<typeof scannedEpisode>,
): Pick<Doc<"seasons">, "name" | "poster" | "externalIds"> | null => {
  if (scanned.preserveExistingMetadata === true) return null;

  const fields = {
    name: scanned.seasonName ?? season.name,
    poster: scanned.seasonPoster ?? season.poster,
    externalIds: keepExternalIds(scanned.seasonExternalIds, season.externalIds),
  };

  return changesAny(season, fields) ? fields : null;
};

/** The metadata fields an episode upsert computes for a new or existing episode row. */
export const episodeFieldsFor = (
  scanned: Infer<typeof scannedEpisode>,
  existing: Doc<"episodes"> | null,
) => ({
  name: scanned.name ?? existing?.name ?? `Episode ${scanned.episodeNumber}`,
  overview: scanned.overview ?? existing?.overview ?? null,
  airDate: scanned.airDate ?? existing?.airDate ?? null,
  runtimeMs: scanned.runtimeMs ?? existing?.runtimeMs ?? null,
  still: scanned.still ?? existing?.still ?? null,
  rating: scanned.rating ?? existing?.rating ?? null,
  externalIds: keepExternalIds(scanned.externalIds, existing?.externalIds),
});

/**
 * What `upsertEpisode` patches onto an existing episode, or `null` when the episode stays
 * untouched (including degraded season-outage fallbacks that preserve stored metadata).
 */
export const episodePatchFor = (
  existing: Doc<"episodes">,
  scanned: Infer<typeof scannedEpisode>,
): ReturnType<typeof episodeFieldsFor> | null => {
  if (scanned.preserveExistingMetadata === true) return null;

  const fields = episodeFieldsFor(scanned, existing);

  return changesAny(existing, fields) ? fields : null;
};

/** Finds or creates a show's season and episode, and updates their names and artwork. */
export const upsertEpisode = async (
  db: Db,
  titleId: Id<"titles">,
  scanned: Infer<typeof scannedEpisode>,
): Promise<Landed<Doc<"episodes">>> => {
  const season = await db
    .query("seasons")
    .withIndex("by_title_number", (q) =>
      q.eq("titleId", titleId).eq("seasonNumber", scanned.seasonNumber),
    )
    .unique();

  const seasonName =
    scanned.seasonName ??
    (scanned.seasonNumber === 0 ? "Specials" : `Season ${scanned.seasonNumber}`);

  const seasonId =
    season?._id ??
    (await insertSeason(db, {
      titleId,
      seasonNumber: scanned.seasonNumber,
      name: seasonName,
      poster: scanned.seasonPoster,
      episodeCount: 0,
      externalIds: keepExternalIds(scanned.seasonExternalIds, undefined),
    }));

  if (season !== null) {
    const seasonFields = seasonPatchFor(season, scanned);

    if (seasonFields !== null) await patchSeason(db, season, seasonFields);
  }

  const existing = await db
    .query("episodes")
    .withIndex("by_title_order", (q) =>
      q
        .eq("titleId", titleId)
        .eq("seasonNumber", scanned.seasonNumber)
        .eq("episodeNumber", scanned.episodeNumber),
    )
    .unique();

  if (existing !== null) {
    const patch = episodePatchFor(existing, scanned);
    const stored = patch === null ? existing : await patchEpisode(db, existing, patch);

    return { row: stored, moved: nothingMoved };
  }

  const fields = episodeFieldsFor(scanned, null);

  const row = fitEpisode({
    titleId,
    seasonId,
    seasonNumber: scanned.seasonNumber,
    episodeNumber: scanned.episodeNumber,
    ...fields,
    presentFileCount: 0,
  });

  const episodeId = await insertEpisode(db, row);
  const seasonDoc = season ?? (await db.get(seasonId));
  const title = await db.get(titleId);

  if (seasonDoc !== null) {
    await patchSeason(db, seasonDoc, { episodeCount: seasonDoc.episodeCount + 1 });
  }

  if (title !== null) await patchTitle(db, title, { episodeCount: title.episodeCount + 1 });

  return {
    row: { ...row, _id: episodeId, _creationTime: Date.now() },
    moved: { ...nothingMoved, episodes: 1 },
  };
};

/** Moves the present-file count of a title, and of its episode when it has one, by `delta`. */
export const adjustPresent = async (
  db: Db,
  titleId: Id<"titles">,
  episodeId: Id<"episodes"> | null,
  delta: number,
): Promise<void> => {
  const title = await db.get(titleId);

  if (title !== null) {
    await patchTitle(db, title, {
      presentFileCount: Math.max(0, title.presentFileCount + delta),
    });
  }

  if (episodeId === null) return;

  const episode = await db.get(episodeId);

  if (episode !== null) {
    await patchEpisode(db, episode, {
      presentFileCount: Math.max(0, episode.presentFileCount + delta),
    });
  }
};

/** A file of a library by path. */
export const fileAt = (
  db: DatabaseReader,
  libraryId: Id<"libraries">,
  path: string,
): Promise<Doc<"mediaFiles"> | null> =>
  db
    .query("mediaFiles")
    .withIndex("by_library_path", (q) => q.eq("libraryId", libraryId).eq("path", path))
    .unique();

/**
 * Every database operation, a `get`, query, insert, patch, or delete, is charged one index range
 * and every insert, patch, or delete one write: an upper bound, since Convex counts at most that.
 * Besides the genre rows, a file costs at most 52 operations and 25 writes: the file, the title it
 * plays now, and the title its key names, read to price it (3); the same read again to write it
 * (3); the title written (1); a season and an episode looked up, written, and the season's and
 * the title's episode counts moved (8); the file written (1); the present-file counts of an old and a new title and episode
 * (8); its thumbnail job read, canceled, queued again, and recorded (16, with 2 to spare), its analysis job enqueued (6, 2), and the
 * library's unmatched-title and missing-file totals, one shard each read and written (4, 2).
 * Each genre row the title has is deleted or patched, and each it gains inserted: one operation
 * and one write each, plus the one query that lists them.
 */
const UPSERT_COST = work(52, 25);

/** The worst case of `upsertScannedItem` for `item`, after reading what prices it (counted). */
export const upsertCost = async (
  db: DatabaseReader,
  libraryId: Id<"libraries">,
  item: Infer<typeof scannedItem>,
): Promise<Work> => {
  const existingFile = await fileAt(db, libraryId, item.file.path);
  const previous = existingFile === null ? null : await db.get(existingFile.titleId);

  const named = await db
    .query("titles")
    .withIndex("by_library_match", (q) =>
      q.eq("libraryId", libraryId).eq("matchKey", item.title.matchKey),
    )
    .first();

  const stored = Math.max(genreRows(previous?.genres ?? []), genreRows(named?.genres ?? []));
  const rows = 1 + stored + genreRows(item.title.genres);

  return addWork(UPSERT_COST, work(rows, rows));
};

/**
 * The worst case of `markFileMissing`: the file looked up, its thumbnail job read and canceled,
 * its state cleared, the file marked, its title's and episode's present counts moved, and its
 * library's missing-file total moved.
 */
export const MISSING_COST = work(18, 9);

/**
 * The worst case of rewriting `current` from `scanned`: its row, each genre row, and its library's
 * unmatched-title total, one shard read and written.
 */
export const rewriteCost = (current: Doc<"titles">, scanned: ScannedTitle): Work => {
  const rows = 2 + genreRows(current.genres) + genreRows(scanned.genres);

  return work(rows + 2, rows + 1);
};

/** The worst case of `writeOverrides` on `current`: its row, and each of its genre rows. */
export const overridesCost = (current: Doc<"titles">): Work => {
  const rows = 2 + 2 * genreRows(current.genres);

  return work(rows, rows);
};

/**
 * The worst case of `upsertEpisode`: a season and an episode looked up and written, the season
 * read again and its count moved, and the title read and its episode count moved.
 */
export const EPISODE_COST = work(10, 5);

/**
 * Inserts or updates one scanned file with its title and episode, and queues scrub thumbnails
 * when the file is new or changed. A title an admin matched by hand keeps its metadata.
 */
export const upsertScannedItem = async (
  ctx: JobCtx,
  libraryId: Id<"libraries">,
  item: Infer<typeof scannedItem>,
): Promise<Landed<Infer<typeof upsertedFile>>> => {
  const { db } = ctx;
  const existingFile = await fileAt(db, libraryId, item.file.path);
  const previousTitle = existingFile === null ? null : await db.get(existingFile.titleId);
  const title = await upsertTitle(db, libraryId, item.title, previousTitle);

  const episode =
    title.row.kind === "show" && item.episode !== null
      ? await upsertEpisode(db, title.row._id, item.episode)
      : null;

  const episodeId = episode?.row._id ?? null;

  const landed = {
    path: item.file.path,
    titleId: title.row._id,
    episodeId,
    titleCreditsHash: title.row.creditsHash ?? null,
    episodeCreditsHash: episode?.row.creditsHash ?? null,
    collectionHash: title.row.collectionHash ?? null,
  };

  const fields = {
    titleId: title.row._id,
    episodeId,
    sizeBytes: item.file.sizeBytes,
    mtimeMs: item.file.mtimeMs,
    probe: item.file.probe,
    externalSubtitles: item.file.externalSubtitles,
    versionName: item.file.versionName,
    sidecarDigest: item.file.sidecarDigest ?? null,
    probeRevision: item.file.probeRevision,
    hdr: (item.file.probe.video[0]?.hdr ?? "none") !== "none",
    missing: false,
  };

  const found = {
    titles: title.moved.titles,
    episodes: episode?.moved.episodes ?? 0,
  };

  if (existingFile === null) {
    const now = Date.now();

    const row = withChapterSegments(null, {
      libraryId,
      path: item.file.path,
      ...fields,
      addedAt: now,
    });

    const fileId = await insertMediaFile(db, row);

    await adjustPresent(db, title.row._id, episodeId, 1);
    const inserted = { ...row, _id: fileId, _creationTime: now };

    await queueTrickplay(ctx, inserted, false);
    await queueSegmentAnalysis(ctx, inserted);

    return { row: { ...landed, fileId }, moved: { ...found, files: 1 } };
  }

  const {
    _id: _fileId,
    _creationTime: _created,
    missingSince: _wasMissingSince,
    ...present
  } = existingFile;

  const next = withChapterSegments(existingFile, { ...present, ...fields });
  const changed = changesAny(existingFile, { ...next, missingSince: undefined });
  const stillThere = changed ? await replaceMediaFile(db, existingFile, next) : existingFile;

  await queueTrickplay(ctx, stillThere, false);
  await queueSegmentAnalysis(ctx, stillThere);
  await queueDownloadTimings(ctx, stillThere);

  const moved = existingFile.titleId !== title.row._id || existingFile.episodeId !== episodeId;

  if (!existingFile.missing && moved) {
    await adjustPresent(db, existingFile.titleId, existingFile.episodeId, -1);
  }

  if (existingFile.missing || moved) await adjustPresent(db, title.row._id, episodeId, 1);

  return { row: { ...landed, fileId: existingFile._id }, moved: { ...found, files: 0 } };
};

/** Keep editorial fields on the file even when a new scan changes its probe or parent. */
export const upsertExtra = async (
  db: Db,
  libraryId: Id<"libraries">,
  item: Infer<typeof scannedExtra>,
) => {
  const { path, titleId, file, seasonNumber } = item;
  const parent = await db.get(titleId);

  if (!parent || parent.purging || parent.libraryId !== libraryId || (file && file.path !== path))
    return false;
  const stored = await fileAt(db, libraryId, path);

  if (stored !== null && !stored.extra) return false;

  const extra = {
    ...(stored?.extra ?? {
      title: item.title.slice(0, 255),
      kind: item.kind,
      order: 0,
      hidden: false,
    }),
    seasonNumber: parent.kind === "show" ? seasonNumber : null,
  };

  if (file === null) {
    if (stored) await patchMediaFile(db, stored, { titleId, extra });

    return false;
  }

  const fields = {
    ...file,
    titleId,
    extra,
    episodeId: null,
    missing: false,
    sidecarDigest: file.sidecarDigest ?? null,
    hdr: (file.probe.video[0]?.hdr ?? "none") !== "none",
  };

  if (stored) {
    const { _id, _creationTime: _time, missingSince: _missing, ...present } = stored;
    await replaceMediaFile(db, stored, { ...present, ...fields });

    return false;
  }

  await insertMediaFile(db, { ...fields, libraryId, addedAt: Date.now() });

  return true;
};

/** The worst case of `refreshProbe`: the file looked up and written, analysis enqueued. */
export const REFRESH_COST = work(10, 4);

/** What `refreshProbe` did with a probe read again. */
export type Refreshed = "written" | "unfit" | "skipped";

/**
 * Writes the probe a scan read again of a file it found unchanged, the reader revision that read
 * it, the HDR flag and chapter segments that probe decides. The file keeps its title, episode,
 * version name, added date, subtitles, scrub thumbnails, and the history pointing at its title.
 * Room for a larger probe comes out of the probe alone (`patchMediaFileProbe`); a probe that
 * cannot fit without its video tracks is not written (`unfit`), so the file keeps its old probe
 * and revision. A file missing, gone, or changed since the scan found it (another size or
 * modification time) is left for the scan that reads it as changed (`skipped`).
 */
export const refreshProbe = async (
  ctx: JobCtx,
  libraryId: Id<"libraries">,
  file: Infer<typeof reprobedFile>,
): Promise<Refreshed> => {
  const stored = await fileAt(ctx.db, libraryId, file.path);

  if (
    stored === null ||
    stored.missing ||
    stored.sizeBytes !== file.sizeBytes ||
    stored.mtimeMs !== file.mtimeMs
  ) {
    return "skipped";
  }

  const { _id, _creationTime, ...fields } = stored;
  const next = withChapterSegments(stored, { ...fields, probe: file.probe });
  const fitted = await patchMediaFileProbe(ctx.db, stored, next, file.probeRevision);

  if (fitted === null) return "unfit";

  await queueSegmentAnalysis(ctx, fitted);

  return "written";
};

/**
 * Marks a file missing. Its title and episode stay, with any history pointing at them; its scrub
 * thumbnails are forgotten, so a file that returns gets new ones. Answers whether it changed.
 */
export const markFileMissing = async (
  ctx: JobCtx,
  libraryId: Id<"libraries">,
  path: string,
): Promise<boolean> => {
  const file = await fileAt(ctx.db, libraryId, path);

  if (file === null || file.missing) return false;

  const forgotten = await forgetTrickplay(ctx, file);

  await patchMediaFile(ctx.db, forgotten, { missing: true, missingSince: Date.now() });

  if (!file.extra) await adjustPresent(ctx.db, file.titleId, file.episodeId, -1);

  return true;
};
