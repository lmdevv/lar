import type { GenericDocument, WithoutSystemFields } from "convex/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  fitCollection,
  fitCredit,
  fitEpisode,
  fitGenreRow,
  fitMediaFile,
  fitPerson,
  fitProbeBeside,
  fitProgress,
  fitSeason,
  fitTitle,
  fitViewing,
} from "./fit";
import { countMissing, countUnmatched } from "./totals";

/**
 * The only writer of the movies tables: every insert, patch, and replace of a title, title genre,
 * season, episode, person, credit, media file, collection, collection item, progress row, list
 * entry, watch mark, or import plan goes through here (a test fails on any other). Titles,
 * episodes, people, credits, and collections are fitted within their bounds as whole documents
 * (ADR 0024), so the reads may reserve those bounds (ADR 0005); the other tables hold ids, numbers,
 * literals, and fields bounded where the server functions parse them. Each write of a title or a
 * file moves its library's unmatched-title or missing-file total in the same mutation.
 */

type Db = MutationCtx["db"];

type Fields<T extends keyof Rows> = WithoutSystemFields<Rows[T]>;

/** A row's fields as its writer's callers give them: the writer sets its tie. */
type Untied<T extends "titles" | "credits" | "collections"> = Omit<Fields<T>, "tie">;

/** A tie for a new row: unique, and never changed after its insert (ADR 0005). */
const newTie = (): string => crypto.randomUUID();

/** Fields to write over a row, as Convex patches them: an undefined optional field is removed. */
type Patch<Row extends GenericDocument> = {
  readonly [K in keyof WithoutSystemFields<Row>]?: undefined extends WithoutSystemFields<Row>[K]
    ? WithoutSystemFields<Row>[K] | undefined
    : WithoutSystemFields<Row>[K];
};

interface Rows {
  readonly titles: Doc<"titles">;
  readonly seasons: Doc<"seasons">;
  readonly mediaFiles: Doc<"mediaFiles">;
  readonly episodes: Doc<"episodes">;
  readonly people: Doc<"people">;
  readonly credits: Doc<"credits">;
  readonly collections: Doc<"collections">;
}

/** Inserts a title with a new tie and answers it as stored, but for its creation time. */
export const insertTitle = async (
  db: Db,
  fields: Untied<"titles">,
): Promise<Fields<"titles"> & { readonly _id: Id<"titles"> }> => {
  const stored = fitTitle({ ...fields, tie: newTie() });
  const _id = await db.insert("titles", stored);

  await countUnmatched(db, null, stored);

  return { ...stored, _id };
};

/** Writes `fields` over a title, fitting the merged document; answers the title as stored. */
export const patchTitle = async (
  db: Db,
  existing: Doc<"titles">,
  fields: Partial<Untied<"titles">>,
): Promise<Doc<"titles">> => {
  const merged: Doc<"titles"> = { ...existing, ...fields };
  const fitted = fitTitle(merged);

  if (fitted === merged) await db.patch(existing._id, fields);
  else await db.replace(existing._id, fitted);

  await countUnmatched(db, existing, fitted);

  return fitted;
};

export const insertEpisode = async (db: Db, fields: Fields<"episodes">): Promise<Id<"episodes">> =>
  db.insert("episodes", fitEpisode(fields));

/** Writes `fields` over an episode, fitting the merged document; answers it as stored. */
export const patchEpisode = async (
  db: Db,
  existing: Doc<"episodes">,
  fields: Partial<Fields<"episodes">>,
): Promise<Doc<"episodes">> => {
  const merged: Doc<"episodes"> = { ...existing, ...fields };
  const fitted = fitEpisode(merged);

  if (fitted === merged) await db.patch(existing._id, fields);
  else await db.replace(existing._id, fitted);

  return fitted;
};

export const insertPerson = async (db: Db, fields: Fields<"people">): Promise<Id<"people">> =>
  db.insert("people", fitPerson(fields));

/** Writes `fields` over a person, fitting the merged document; answers them as stored. */
export const patchPerson = async (
  db: Db,
  existing: Doc<"people">,
  fields: Partial<Fields<"people">>,
): Promise<Doc<"people">> => {
  const merged: Doc<"people"> = { ...existing, ...fields };
  const fitted = fitPerson(merged);

  if (fitted === merged) await db.patch(existing._id, fields);
  else await db.replace(existing._id, fitted);

  return fitted;
};

export const insertCredit = async (db: Db, fields: Untied<"credits">): Promise<Id<"credits">> =>
  db.insert("credits", fitCredit({ ...fields, tie: newTie() }));

export const insertCollection = async (
  db: Db,
  fields: Untied<"collections">,
): Promise<Id<"collections">> =>
  db.insert("collections", fitCollection({ ...fields, tie: newTie() }));

/** Writes `fields` over a collection, fitting the merged document; answers it as stored. */
export const patchCollection = async (
  db: Db,
  existing: Doc<"collections">,
  fields: Partial<Untied<"collections">>,
): Promise<Doc<"collections">> => {
  const merged: Doc<"collections"> = { ...existing, ...fields };
  const fitted = fitCollection(merged);

  if (fitted === merged) await db.patch(existing._id, fields);
  else await db.replace(existing._id, fitted);

  return fitted;
};

export const insertTitleGenre = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"titleGenres">>,
): Promise<Id<"titleGenres">> => db.insert("titleGenres", fitGenreRow(fields));

export const patchTitleGenre = async (
  db: Db,
  id: Id<"titleGenres">,
  fields: Partial<WithoutSystemFields<Doc<"titleGenres">>>,
): Promise<void> => db.patch(id, fitGenreRow(fields));

export const insertSeason = async (db: Db, fields: Fields<"seasons">): Promise<Id<"seasons">> =>
  db.insert("seasons", fitSeason(fields));

/** Writes `fields` over a season, fitting the merged document; answers it as stored. */
export const patchSeason = async (
  db: Db,
  existing: Doc<"seasons">,
  fields: Partial<Fields<"seasons">>,
): Promise<Doc<"seasons">> => {
  const merged: Doc<"seasons"> = { ...existing, ...fields };
  const fitted = fitSeason(merged);

  if (fitted === merged) await db.patch(existing._id, fields);
  else await db.replace(existing._id, fitted);

  return fitted;
};

export const insertMediaFile = async (
  db: Db,
  fields: Fields<"mediaFiles">,
): Promise<Id<"mediaFiles">> => {
  const stored = fitMediaFile(fields);
  const id = await db.insert("mediaFiles", stored);

  await countMissing(db, null, stored);

  return id;
};

/** Writes `fields` over a media file, fitting the merged document; answers it as stored. */
export const patchMediaFile = async (
  db: Db,
  existing: Doc<"mediaFiles">,
  fields: Partial<Fields<"mediaFiles">>,
): Promise<Doc<"mediaFiles">> => {
  const merged: Doc<"mediaFiles"> = { ...existing, ...fields };
  const fitted = fitMediaFile(merged);

  if (fitted === merged) await db.patch(existing._id, fields);
  else await db.replace(existing._id, fitted);

  await countMissing(db, existing, fitted);

  return fitted;
};

/**
 * Writes a probe read again over a media file, with the reader revision that read it and the HDR
 * flag it decides, and nothing else: the probe shrunk to fit beside the file's other fields as
 * they are stored (`fitProbeBeside`), which never change. Writes nothing and answers false when
 * the probe cannot fit without dropping its video tracks.
 */
export const patchMediaFileProbe = async (
  db: Db,
  existing: Doc<"mediaFiles">,
  probe: Fields<"mediaFiles">["probe"],
  probeRevision: number,
): Promise<boolean> => {
  const fitted = fitProbeBeside(existing, probe, probeRevision);

  if (fitted === undefined) return false;

  await db.patch(existing._id, {
    probe: fitted,
    probeRevision,
    hdr: (fitted.video[0]?.hdr ?? "none") !== "none",
  });

  return true;
};

/**
 * Writes `next` as the whole of a media file, fitted, so a field `next` leaves out is removed;
 * answers the file as stored.
 */
export const replaceMediaFile = async (
  db: Db,
  existing: Doc<"mediaFiles">,
  next: Fields<"mediaFiles">,
): Promise<Doc<"mediaFiles">> => {
  const fitted = fitMediaFile(next);

  await db.replace(existing._id, fitted);
  await countMissing(db, existing, fitted);

  return { ...fitted, _id: existing._id, _creationTime: existing._creationTime };
};

export const insertCollectionItem = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"collectionItems">>,
): Promise<Id<"collectionItems">> => db.insert("collectionItems", fields);

export const patchCollectionItem = async (
  db: Db,
  id: Id<"collectionItems">,
  fields: Patch<Doc<"collectionItems">>,
): Promise<void> => db.patch(id, fields);

export const insertProgress = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"watchProgress">>,
): Promise<Id<"watchProgress">> => db.insert("watchProgress", fitProgress(fields));

export const patchProgress = async (
  db: Db,
  id: Id<"watchProgress">,
  fields: Patch<Doc<"watchProgress">>,
): Promise<void> => db.patch(id, fitProgress(fields));

/** Records the server's start time for this issued playback ID. */
export const insertPlaybackStart = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"moviePlaybackStarts">>,
): Promise<Id<"moviePlaybackStarts">> => db.insert("moviePlaybackStarts", fields);

/** Removes a playback start after its reporting window. */
export const deletePlaybackStart = (db: Db, id: Id<"moviePlaybackStarts">): Promise<void> =>
  db.delete(id);

export const insertViewing = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"viewings">>,
): Promise<Id<"viewings">> => db.insert("viewings", fitViewing(fields));

/** Moves a viewing on: only its counted fields change after it is written. */
export const patchViewing = async (
  db: Db,
  id: Id<"viewings">,
  fields: Pick<Doc<"viewings">, "watchedMs" | "toPositionMs" | "lastAt" | "session">,
): Promise<void> => db.patch(id, fields);

/** Playlist metadata is bounded on input. Only the grants table determines ownership. */
export const insertPlaylist = (db: Db, fields: WithoutSystemFields<Doc<"videoPlaylists">>) =>
  db.insert("videoPlaylists", fields);

/** Applies metadata or count changes in the same transaction as the entry edits. */
export const patchPlaylist = (
  db: Db,
  id: Id<"videoPlaylists">,
  fields: Patch<Doc<"videoPlaylists">>,
) => db.patch(id, fields);

/** Each occurrence has its own identity, even for repeated episodes. */
export const insertPlaylistItem = (
  db: Db,
  fields: WithoutSystemFields<Doc<"videoPlaylistItems">>,
) => db.insert("videoPlaylistItems", fields);

/** Moves an entry without changing the identity used by players. */
export const positionPlaylistItem = (db: Db, id: Id<"videoPlaylistItems">, position: number) =>
  db.patch(id, { position });

export const insertListEntry = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"myList">>,
): Promise<Id<"myList">> => db.insert("myList", fields);

export const insertWatchMark = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"watchMarks">>,
): Promise<Id<"watchMarks">> => db.insert("watchMarks", fields);

export const patchWatchMark = async (
  db: Db,
  id: Id<"watchMarks">,
  fields: Patch<Doc<"watchMarks">>,
): Promise<void> => db.patch(id, fields);

export const insertImportPlan = async (
  db: Db,
  fields: WithoutSystemFields<Doc<"importPlans">>,
): Promise<Id<"importPlans">> => db.insert("importPlans", fields);

export const patchImportPlan = async (
  db: Db,
  id: Id<"importPlans">,
  fields: Patch<Doc<"importPlans">>,
): Promise<void> => db.patch(id, fields);
