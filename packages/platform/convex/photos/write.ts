import { derivedFolder, originalPath, partPath, versionFolder } from "@lar-media/contracts/photos";
import type { WithoutSystemFields } from "convex/server";
import { ConvexError } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { deleteCounter, incrementCounter, readCounter } from "../core/lib/counters";
import { inOrder } from "../core/lib/inOrder";
import { paginate } from "../core/lib/paginate";
import { grantCreator } from "../core/permissions/grants";
import { keptBy } from "../core/scans";
import { fitPhoto } from "./fit";
import { asClip, asVideo, fieldsOf, isVaultPhoto, purged } from "./life";
import type { PhotoFields } from "./life";
import { clipsWith, joinedBy } from "./live";
import type { Change, HeldIn, Holds, Joined } from "./live";
import { monthOf } from "./months";
import {
  NOTE_MS,
  askedRun,
  caughtUp,
  continued,
  livedBy,
  noted,
  startedAt,
  startedRun,
  trashTime,
} from "./trashClock";
import type { TrashState } from "./trashClock";

/**
 * The only module that writes the photos tables, which the `media/photos-writer` lint rule keeps
 * so (ADR 0032). A photo's row, its month's count, and its vault's bytes change in one place,
 * `movePhotos`, in one transaction, so a count always matches the rows it counts.
 */

type Db = MutationCtx["db"];

type WriteCtx = Pick<MutationCtx, "db" | "scheduler">;

/** Every id a photo can have for its place: a vault or a photo library. */
export type PlaceId = Doc<"photos">["place"];

type Untied<Fields> = Fields extends PhotoFields ? Omit<Fields, "tie"> : never;

/** A photo not stored yet; the writer gives it its tie. */
export type NewPhoto = Untied<PhotoFields>;

/**
 * One photo's change: a new photo (`before` null), one written again on the same shelf or another,
 * or one deleted (`after` null).
 */
export type PhotoMove =
  | { readonly before: null; readonly after: NewPhoto }
  | { readonly before: Doc<"photos">; readonly after: PhotoFields | null };

/** What was gone when a photo, or a vault for one, was to be written. */
export type GoneThing = "place" | "owner";

const GONE = {
  place: "The vault, library, or folder these photos were for is gone",
  owner: "The person this vault was for has no account now",
} as const satisfies Readonly<Record<GoneThing, string>>;

/**
 * An upload or a scan was overtaken: the place its photos were for, or the person its vault was
 * for, was deleted meanwhile, or the library let go of the folder. `data.gone` says which. It is
 * thrown before anything is written, so a caller may catch it and go on, and a client that gets it
 * sees a `not_found` refusal.
 */
export class GoneError extends ConvexError<{
  readonly code: "not_found";
  readonly message: string;
  readonly gone: GoneThing;
}> {
  constructor(gone: GoneThing) {
    super({ code: "not_found", message: GONE[gone], gone });
  }
}

/** What `movePhotos` did. */
export interface Moved {
  /** The new photos, in the order of the moves that made them. */
  readonly inserted: ReadonlyArray<Id<"photos">>;
  /**
   * How many more, and how many fewer, photos their places show with a file on disk, the clips of Live
   * Photos left out, which whoever changes a library's photos reports to the core for its item count.
   */
  readonly added: number;
  readonly removed: number;
}

const vaultBytes = (vaultId: Id<"photoVaults">): string => `photoVaultBytes:${vaultId}`;

/** The bytes of every original a vault holds, its archive and trash included: at most 16 reads. */
export const bytesIn = (db: DatabaseReader, vaultId: Id<"photoVaults">): Promise<number> =>
  readCounter(db, vaultBytes(vaultId));

/** A person's vault, or null before their first upload: one index range. */
export const vaultOf = (
  db: DatabaseReader,
  ownerId: Id<"users">,
): Promise<Doc<"photoVaults"> | null> =>
  db
    .query("photoVaults")
    .withIndex("by_owner", (q) => q.eq("ownerId", ownerId))
    .unique();

type Counted = Pick<Doc<"photos">, "place" | "shelf" | "takenAt">;

/** What a photo adds to its place: its month on its shelf, or nothing while it is purged. */
const monthRowOf = (photo: Counted | null) =>
  photo === null || photo.shelf === "purging"
    ? null
    : { place: photo.place, shelf: photo.shelf, month: monthOf(photo.takenAt) };

type MonthRow = WithoutSystemFields<Doc<"photoMonths">>;

/** Adds up changes that share a key, dropping those that cancel out. */
const summed = <Entry>(
  changes: ReadonlyArray<{ readonly key: string; readonly entry: Entry; readonly by: number }>,
): ReadonlyArray<{ readonly entry: Entry; readonly by: number }> => {
  const totals = new Map<string, { readonly entry: Entry; readonly by: number }>();

  for (const { key, entry, by } of changes) {
    totals.set(key, { entry, by: (totals.get(key)?.by ?? 0) + by });
  }

  return [...totals.values()].filter((total) => total.by !== 0);
};

const moveMonth = async (
  db: Db,
  { place, shelf, month }: Omit<MonthRow, "count">,
  by: number,
): Promise<void> => {
  const row = await db
    .query("photoMonths")
    .withIndex("by_place_shelf_month", (q) =>
      q.eq("place", place).eq("shelf", shelf).eq("month", month),
    )
    .unique();

  const count = (row?.count ?? 0) + by;

  if (count < 0) throw new Error(`${month} on ${shelf} of ${place} would hold ${count} photos`);

  if (row === null) {
    await db.insert("photoMonths", { place, shelf, month, count });
  } else if (count === 0) {
    await db.delete(row._id);
  } else {
    await db.patch(row._id, { count });
  }
};

/**
 * Refuses a move that does not start from the row as it is stored, which would count it twice.
 *
 * @throws Error on a photo moved twice in one call, one written since it was read, or one taken to
 * another place or given another tie: a defect in the caller.
 */
const requireCurrent = async (db: Db, moves: ReadonlyArray<PhotoMove>): Promise<void> => {
  const known = moves.flatMap(({ before, after }) => (before === null ? [] : [{ before, after }]));

  if (new Set(known.map(({ before }) => before._id)).size !== known.length) {
    throw new Error("One call moves a photo once");
  }

  await Promise.all(
    known.map(async ({ before, after }) => {
      const stored = await db.get(before._id);

      if (
        stored === null ||
        stored.shelf !== before.shelf ||
        stored.takenAt !== before.takenAt ||
        stored.bytes !== before.bytes ||
        stored.clip !== before.clip
      ) {
        throw new Error(`Photo ${before._id} changed since it was read`);
      }

      if (after !== null && (after.place !== before.place || after.tie !== before.tie)) {
        throw new Error(`Photo ${before._id} keeps its place and its tie`);
      }
    }),
  );
};

/**
 * Which photos `place` holds now: a vault that is there, any; a library, those in a folder it has.
 *
 * @throws Error when the place is a library of another kind, a defect in the caller.
 */
const holdsIn = async (db: Db, place: PlaceId): Promise<Holds> => {
  const libraryId = db.normalizeId("libraries", place);

  if (libraryId === null) {
    const there = (await db.get(place)) !== null;

    return () => there;
  }

  const library = await db.get(libraryId);

  if (library === null) return () => false;

  if (library.kind !== "photos") throw new Error(`${place} is a library of ${library.kind}`);

  const keeps = await keptBy(db, libraryId);

  return ({ source }) => source.kind === "file" && keeps(source.path);
};

/** Which photos each place holds, read once for each however often it is asked. */
const placesOf = (db: Db): HeldIn => {
  const places = new Map<PlaceId, Promise<Holds>>();

  return (place) => {
    const holds = places.get(place) ?? holdsIn(db, place);

    places.set(place, holds);

    return holds;
  };
};

/**
 * Refuses to add a photo to a place that does not hold it, or to write one there again. Nothing
 * would delete a new one. A purge walks a library's photos once, so one written again might move
 * behind it and stay; refused, every photo a purge has to delete stays where it is until then.
 * Only a move to `purging` or a delete goes through.
 *
 * @throws GoneError
 */
const requireHeld = async (heldIn: HeldIn, moves: ReadonlyArray<PhotoMove>): Promise<void> => {
  const kept = moves.flatMap(({ before, after }) =>
    after === null || (before !== null && after.shelf === "purging") ? [] : [after],
  );

  const held = await Promise.all(kept.map(async (photo) => (await heldIn(photo.place))(photo)));

  if (held.includes(false)) throw new GoneError("place");
};

/** A tie for a new photo: unique, and never changed after its insert (ADR 0005). */
const newTie = (): string => crypto.randomUUID();

/** Writes a photo again, and has the dates its favorites and albums copied follow a new date. */
const rewrite = async (ctx: WriteCtx, before: Doc<"photos">, after: PhotoFields): Promise<void> => {
  await ctx.db.replace(before._id, after);

  if (after.takenAt !== before.takenAt) {
    await ctx.scheduler.runAfter(0, internal.photos.dates.follow, {
      photoId: before._id,
      takenAt: after.takenAt,
      copies: "photoFavorites",
      cursor: null,
    });
  }
};

/** Bytes a photo holds of its vault: its original's size until it is purged. */
const heldBytes = (photo: PhotoFields | null): number =>
  photo === null || photo.shelf === "purging" ? 0 : photo.bytes;

/** Whether a library counts a photo: its file is there, and it is not the clip of another. */
const isItem = (photo: PhotoFields | null): boolean =>
  photo !== null &&
  photo.shelf !== "purging" &&
  photo.shelf !== "missing" &&
  photo.shelf !== "clip";

/** Where the original of a vault's photo is, inside `PHOTOS_DIR`; none for a library's. */
const originalOf = (photo: PhotoFields): ReadonlyArray<string> =>
  isVaultPhoto(photo)
    ? [
        originalPath({
          vaultId: photo.place,
          uploadId: photo.source.uploadId,
          name: photo.name,
        }),
      ]
    : [];

/**
 * What a photo's change leaves unused in `PHOTOS_DIR`: the folder of a version when it has another
 * now, and its original when it has another; and of a deleted photo its original and its whole
 * folder, which a job that was reading it may have written since.
 */
const unused = (before: Doc<"photos">, after: PhotoFields | null): ReadonlyArray<string> => {
  if (after === null) return [derivedFolder(before._id), ...originalOf(before)];

  const kept = originalOf(after);

  return [
    ...(before.version === null || before.version === after.version
      ? []
      : [versionFolder(before._id, before.version)]),
    ...originalOf(before).filter((path) => !kept.includes(path)),
  ];
};

/**
 * The latest time that any photo of a vault ever had in its trash. One that has it not noted has
 * the photos there and its last emptying to tell it by, as nothing left its trash since.
 */
export const trashedUpTo = async (
  db: DatabaseReader,
  { _id: vaultId, lastTrashedAt, emptiedAt = 0 }: Doc<"photoVaults">,
): Promise<number> => {
  if (lastTrashedAt !== undefined) return lastTrashedAt;

  const last = await db
    .query("photos")
    .withIndex("by_place_shelf_trashed", (q) => q.eq("place", vaultId).eq("shelf", "trash"))
    .order("desc")
    .first();

  return last?.shelf === "trash" ? Math.max(emptiedAt, last.trashedAt) : emptiedAt;
};

/** Notes the latest time in the trash with each vault that `moves` put photos in it or take out. */
const noteTrashed = async (db: Db, moves: ReadonlyArray<PhotoMove>): Promise<void> => {
  const times = new Map<Id<"photoVaults">, number>();

  for (const photo of moves.flatMap(({ before, after }) => [before, after])) {
    if (photo?.shelf === "trash") {
      times.set(photo.place, Math.max(times.get(photo.place) ?? 0, photo.trashedAt));
    }
  }

  await Promise.all(
    [...times].map(async ([vaultId, time]) => {
      const vault = await db.get(vaultId);

      if (vault === null) return;

      const lastTrashedAt = Math.max(await trashedUpTo(db, vault), time);

      if (lastTrashedAt !== vault.lastTrashedAt) await db.patch(vaultId, { lastTrashedAt });
    }),
  );
};

/** What `writePhotos` wrote. */
interface Written extends Moved {
  readonly changes: ReadonlyArray<Change>;
}

/** Writes each photo of `moves`, and moves the counts and bytes with it. */
const writePhotos = async (ctx: WriteCtx, moves: ReadonlyArray<PhotoMove>): Promise<Written> => {
  await noteTrashed(ctx.db, moves);

  const now = Date.now();

  const written = moves.map(({ before, after }) => ({
    before,
    after:
      after === null ? null : fitPhoto("tie" in after ? after : { ...after, tie: newTie() }, now),
  }));

  const changes = await Promise.all(
    written.map(async ({ before, after }): Promise<ReadonlyArray<Change>> => {
      if (before === null) {
        return after === null
          ? []
          : [{ id: await ctx.db.insert("photos", after), before: null, after }];
      }

      if (after === null) await ctx.db.delete(before._id);
      else await rewrite(ctx, before, after);

      return [{ id: before._id, before, after }];
    }),
  );

  const months = summed(
    written.flatMap(({ before, after }) =>
      [
        { row: monthRowOf(before), by: -1 },
        { row: monthRowOf(after), by: 1 },
      ].flatMap(({ row, by }) =>
        row === null ? [] : [{ key: `${row.place}|${row.shelf}|${row.month}`, entry: row, by }],
      ),
    ),
  );

  const bytes = summed(
    written.flatMap(({ before, after }) => {
      const photo = after ?? before;

      return photo !== null && isVaultPhoto(photo)
        ? [{ key: photo.place, entry: photo.place, by: heldBytes(after) - heldBytes(before) }]
        : [];
    }),
  );

  await Promise.all([
    ...months.map(async ({ entry, by }) => moveMonth(ctx.db, entry, by)),
    ...bytes.map(async ({ entry, by }) => incrementCounter(ctx.db, vaultBytes(entry), by)),
    ...written
      .flatMap(({ before, after }) => (before === null ? [] : unused(before, after)))
      .map(async (path) => ctx.db.insert("photoGarbage", { path, at: now })),
  ]);

  return {
    changes: changes.flat(),
    inserted: changes.flat().flatMap(({ id, before }) => (before === null ? [id] : [])),
    added: written.filter(({ before, after }) => isItem(after) && !isItem(before)).length,
    removed: written.filter(({ before, after }) => isItem(before) && !isItem(after)).length,
  };
};

/**
 * What a photo that `joinedBy` names becomes. One in the trash starts its days there anew with a clip
 * that was on show by itself, as one just uploaded is: that is not to go before it was there for as
 * long as any other. A clip from the trash brings its time along, if it is later. One that another
 * photo on show had, or one that is deleted, changes no time, so an emptied trash keeps no duplicate
 * whose clip changed on the way.
 */
const joinedAs = async (
  ctx: WriteCtx,
  { photo, clip, from, of, was }: Joined,
): Promise<PhotoFields> => {
  if (of !== null) return { ...asClip(photo), clip };

  if (photo.shelf === "clip") return { ...asVideo(photo, was), clip };

  const fields: PhotoFields = { ...fieldsOf(photo), clip };

  if (fields.shelf !== "trash" || from === null) return fields;

  if (from.shelf === "trash") {
    return { ...fields, trashedAt: Math.max(fields.trashedAt, from.trashedAt) };
  }

  if (from._id !== clip) return fields;

  const vault = await ctx.db.get(fields.place);

  return vault === null ? fields : { ...fields, trashedAt: await nextTrashTime(ctx, vault) };
};

/** Rows of each kind that one call hands from a clip to its photo as they are joined. */
const CARRIED_AT_ONCE = 5;

/**
 * Joins the Live Photos that `changes` touched, and parts them (`joinedBy`). A video that becomes a
 * clip hands what a person did with it to its photo.
 */
const joinLive = async (
  ctx: WriteCtx,
  changes: ReadonlyArray<Change>,
  heldIn: HeldIn,
): Promise<Written> => {
  const joined = await joinedBy(ctx.db, changes, heldIn);

  // One at a time, as each sets the trash's clock on.
  const moves = await inOrder(joined, async (one) => ({
    before: one.photo,
    after: await joinedAs(ctx, one),
  }));

  const written = await writePhotos(ctx, moves);

  await Promise.all(
    joined.map(async ({ photo, of }) => {
      if (of === null || photo.shelf === "clip") return;

      if (await carryOver(ctx.db, photo._id, of, CARRIED_AT_ONCE)) {
        await ctx.scheduler.runAfter(0, internal.photos.carry.rest, { clipId: photo._id });
      }
    }),
  );

  return written;
};

/**
 * The one writer of photos: inserts, rewrites, and deletes each photo of `moves`, and moves its
 * months' counts and its vault's bytes by the difference, with one write for each month touched.
 * When a photo's date changes, the dates its favorites and albums copied follow in scheduled
 * batches. The pictures of a version, and the originals, that no photo has any more become garbage.
 * Before a photo goes into a vault's trash or out of it, the vault notes the latest time there. The
 * Live Photos that the moves complete or break up are joined and parted with them (`live.ts`), so it
 * may write photos that `moves` do not name.
 *
 * It reads each photo it changes again, each place it keeps photos in with a library's folders and
 * claims, a month's row and a counter's shard for each it moves, and the files that share a changed
 * one's `liveId`.
 *
 * @throws GoneError when a place does not hold a photo it was to keep, having written nothing.
 */
export const movePhotos = async (
  ctx: WriteCtx,
  moves: ReadonlyArray<PhotoMove>,
): Promise<Moved> => {
  await requireCurrent(ctx.db, moves);

  const heldIn = placesOf(ctx.db);

  await requireHeld(heldIn, moves);

  const { changes, inserted, added, removed } = await writePhotos(ctx, moves);
  const joined = await joinLive(ctx, changes, heldIn);

  return { inserted, added: added + joined.added, removed: removed + joined.removed };
};

/**
 * Makes `ownerId`'s vault, or finds the one they have: a person has at most one. The owner's grant
 * is made with it, and its resource type lets no one else be given one.
 *
 * @throws GoneError when the owner's account is gone. A deletion removes the account's row before
 * it cleans up, so this also refuses one still being deleted, whose cleanup may be past its vault.
 */
export const makeVault = async (
  ctx: Pick<MutationCtx, "db">,
  ownerId: Id<"users">,
): Promise<Id<"photoVaults">> => {
  if ((await ctx.db.get(ownerId)) === null) throw new GoneError("owner");

  const existing = await vaultOf(ctx.db, ownerId);

  if (existing !== null) return existing._id;

  const vaultId = await ctx.db.insert("photoVaults", { ownerId });

  await grantCreator(ctx, { type: "photoVault", id: vaultId }, ownerId);

  return vaultId;
};

const stateIn = ({ notedAt, lived, from, run, wanted }: Doc<"photoTrash">): TrashState => ({
  notedAt,
  lived,
  from,
  run,
  wanted,
});

const trashRow = (db: DatabaseReader): Promise<Doc<"photoTrash"> | null> =>
  db.query("photoTrash").first();

/** The clock that time in every trash is counted on, and the day's run of the purge. */
export const trashStateOf = async (db: DatabaseReader): Promise<TrashState> => {
  const row = await trashRow(db);

  return row === null ? startedAt(Date.now()) : stateIn(row);
};

/** Whether the note a row names is still to come; one that is running finds itself in progress. */
const isLatest = async (db: DatabaseReader, row: Doc<"photoTrash"> | null): Promise<boolean> => {
  const call = row === null ? null : await db.system.get(row.note);

  return call?.state.kind === "pending" || call?.state.kind === "inProgress";
};

/** The trash's clock, or null in a database that is not known to be the latest (`continued`). */
export const latestTrashState = async (db: DatabaseReader): Promise<TrashState | null> => {
  const row = await trashRow(db);

  return row !== null && (await isLatest(db, row)) ? stateIn(row) : null;
};

/**
 * Changes the trash's clock, and starts it, or its time anew, where it is to (`continued`). Then, and
 * whenever `isNoted`, the next hourly note is scheduled, and the row names it. Writes nothing if all
 * stays as it is.
 */
const changeTrashState = async (
  { db, scheduler }: WriteCtx,
  change: (state: TrashState) => TrashState,
  isNoted = false,
): Promise<TrashState> => {
  const row = await trashRow(db);
  const hasNoteToCome = await isLatest(db, row);
  const state = continued(row === null ? null : stateIn(row), hasNoteToCome, Date.now());
  const changed = change(state);

  if (hasNoteToCome && !isNoted && changed === state) return state;

  const note =
    row !== null && hasNoteToCome && !isNoted
      ? row.note
      : await scheduler.runAfter(NOTE_MS, internal.photos.trash.noteTime, { lived: changed.lived });

  if (row === null) await db.insert("photoTrash", { ...changed, note });
  else await db.replace(row._id, { ...changed, note });

  return changed;
};

/**
 * Notes that the server is up, which is what lets time in the trash count, and begins the run that
 * was asked for as `run` (`noted`). `lived` is what the clock said when this note was scheduled. If
 * it says more now and has a note to come, a restore began that one, and this one ends.
 */
export const noteTrashTime = async (
  ctx: WriteCtx,
  { lived, run }: { readonly lived: number; readonly run: string },
): Promise<TrashState> => {
  const latest = await latestTrashState(ctx.db);

  if (latest !== null && latest.lived > lived) return latest;

  return changeTrashState(ctx, (state) => noted(state, { lived, now: Date.now(), run }), true);
};

/**
 * Schedules an hourly note for `ms` from now that carries `lived`, and has the clock name it, for a
 * test that does not wait an hour. In one transaction, so the note finds itself named as it comes.
 */
export const nameTrashNote = async (
  { db, scheduler }: WriteCtx,
  { lived, ms }: { readonly lived: number; readonly ms: number },
): Promise<Id<"_scheduled_functions">> => {
  const row = await trashRow(db);

  if (row === null) throw new Error("The trash has no clock yet");

  const note = await scheduler.runAfter(ms, internal.photos.trash.noteTime, { lived });

  await db.patch(row._id, { note });

  return note;
};

/** The trash's time for something that happens now and is to be counted from (`caughtUp`). */
export const trashNow = async (ctx: WriteCtx): Promise<number> =>
  livedBy(await changeTrashState(ctx, (state) => caughtUp(state, Date.now())), Date.now());

/** Asks for the day's run of the purge (`askedRun`). */
export const askForTrashRun = (ctx: WriteCtx): Promise<TrashState> =>
  changeTrashState(ctx, askedRun);

/** Takes note that the batches of the run that was asked for are started. */
export const noteTrashRun = (ctx: WriteCtx): Promise<TrashState> =>
  changeTrashState(ctx, startedRun);

/**
 * Takes note that a backup was restored. The note that the database names is cancelled, so its time
 * starts anew (`continued`), as it does in every other database that names that note: also in one
 * that an import still puts back after this, as Convex goes on with one that was cut off.
 */
export const noteRestore = async (ctx: WriteCtx): Promise<TrashState> => {
  const row = await trashRow(ctx.db);

  if (row !== null && (await isLatest(ctx.db, row))) await ctx.scheduler.cancel(row.note);

  return changeTrashState(ctx, (state) => state);
};

/** When photos put in a vault's trash now say they were (`trashTime`). */
export const nextTrashTime = async (ctx: WriteCtx, vault: Doc<"photoVaults">): Promise<number> => {
  const now = await trashNow(ctx);
  const [state, last] = await Promise.all([trashStateOf(ctx.db), trashedUpTo(ctx.db, vault)]);

  return trashTime(state, last, now);
};

/**
 * Marks a vault's trash as emptied by its owner, never earlier than it was marked before:
 * everything that is in it now, or with `asOf` what was put there by then. The clock goes on first,
 * as a mark counts only if it is no earlier than the clock's last start.
 */
export const markEmptied = async (
  ctx: WriteCtx,
  vault: Doc<"photoVaults">,
  asOf?: number,
): Promise<void> => {
  await trashNow(ctx);

  const [last, { from }] = await Promise.all([trashedUpTo(ctx.db, vault), trashStateOf(ctx.db)]);

  await ctx.db.patch(vault._id, {
    emptiedAt: Math.max(vault.emptiedAt ?? 0, asOf ?? Math.max(last, from)),
  });
};

/** Counts the time in a person's trash from now on, as they could not open it until now. */
export const countTrashAnew = async (ctx: WriteCtx, ownerId: Id<"users">): Promise<void> => {
  const vault = await vaultOf(ctx.db, ownerId);

  if (vault !== null) await ctx.db.patch(vault._id, { trashFrom: await trashNow(ctx) });
};

/** Deletes a vault and its byte count, once every photo and upload it held is gone. */
export const deleteVault = async (db: Db, vaultId: Id<"photoVaults">): Promise<void> => {
  await deleteCounter(db, vaultBytes(vaultId));
  await db.delete(vaultId);
};

/** An upload's fields, as `photoUploads` holds them. */
export type UploadFields = WithoutSystemFields<Doc<"photoUploads">>;

/** Adds an upload to a vault. */
export const addUpload = (db: Db, upload: UploadFields): Promise<Id<"photoUploads">> =>
  db.insert("photoUploads", upload);

/** Has an open upload wait for its bytes until `expiresAt`. */
export const renewUpload = (
  db: Db,
  upload: Doc<"photoUploads">,
  expiresAt: number,
): Promise<void> => db.patch(upload._id, { expiresAt });

/** What an upload may have on disk while no photo names its original. */
const filesOf = ({ _id, vaultId, name }: Doc<"photoUploads">): ReadonlyArray<string> => [
  partPath(_id),
  originalPath({ vaultId, uploadId: _id, name }),
];

/** Has the server delete these paths, some time after `at`. */
export const discard = async (
  db: Db,
  paths: ReadonlyArray<string>,
  at = Date.now(),
): Promise<void> => {
  await Promise.all(paths.map(async (path) => db.insert("photoGarbage", { path, at })));
};

/** What the server's photos folder is marked with; null before it first used one. */
export const diskIdOf = async (db: DatabaseReader): Promise<string | null> =>
  (await db.query("photoDisk").first())?.diskId ?? null;

/** Keeps the mark of the photos folder, unless there is one, and answers the one there is. */
export const keepDisk = async (db: Db, diskId: string): Promise<string> => {
  const kept = await diskIdOf(db);

  if (kept === null) await db.insert("photoDisk", { diskId });

  return kept ?? diskId;
};

/** Forgets the mark of the photos folder, so that the next one the server uses is kept. */
export const forgetDisk = async (db: Db): Promise<void> => {
  const kept = await db.query("photoDisk").first();

  if (kept !== null) await db.delete(kept._id);
};

/** What an upload came to. */
export type Receipt = Extract<UploadFields["state"], { readonly kind: "done" }>;

/** Ends an open upload with its receipt. The files of one the vault had already become garbage. */
export const settleUpload = async (
  db: Db,
  upload: Doc<"photoUploads">,
  receipt: Receipt,
  expiresAt: number,
): Promise<void> => {
  await db.patch(upload._id, { state: receipt, expiresAt });

  if (receipt.had) await discard(db, filesOf(upload));
};

/** Forgets an upload. The files of one that was still open become garbage. */
export const dropUpload = async (db: Db, upload: Doc<"photoUploads">): Promise<void> => {
  await db.delete(upload._id);

  if (upload.state.kind === "open") await discard(db, filesOf(upload));
};

/** Forgets up to `rows` uploads of a vault, and answers how many. */
export const dropUploadsOf = async (
  db: Db,
  vaultId: Id<"photoVaults">,
  rows: number,
): Promise<number> => {
  const found = await db
    .query("photoUploads")
    .withIndex("by_vault_state", (q) => q.eq("vaultId", vaultId))
    .take(rows);

  await Promise.all(found.map(async (upload) => dropUpload(db, upload)));

  return found.length;
};

const favoriteOf = (
  db: DatabaseReader,
  userId: Id<"users">,
  photoId: Id<"photos">,
): Promise<Doc<"photoFavorites"> | null> =>
  db
    .query("photoFavorites")
    .withIndex("by_user_photo", (q) => q.eq("userId", userId).eq("photoId", photoId))
    .unique();

/** Whether a photo is one of the person's favorites: one index range, and at most one row. */
export const isFavorite = async (
  db: DatabaseReader,
  userId: Id<"users">,
  photoId: Id<"photos">,
): Promise<boolean> => (await favoriteOf(db, userId, photoId)) !== null;

/**
 * Makes a photo one of the person's favorites, with its date and tie, unless it is already. Says
 * whether it did.
 */
export const addFavorite = async (
  db: Db,
  userId: Id<"users">,
  photo: Doc<"photos">,
): Promise<boolean> => {
  if (await isFavorite(db, userId, photo._id)) return false;

  await db.insert("photoFavorites", {
    userId,
    photoId: photo._id,
    takenAt: photo.takenAt,
    tie: photo.tie,
  });

  return true;
};

/** Takes a photo out of the person's favorites, if it is there. Says whether it was. */
export const dropFavorite = async (
  db: Db,
  userId: Id<"users">,
  photoId: Id<"photos">,
): Promise<boolean> => {
  const row = await favoriteOf(db, userId, photoId);

  if (row === null) return false;

  await db.delete(row._id);

  return true;
};

/** Deletes up to `rows` of what a person favors, and answers how many. */
export const dropFavoritesOf = async (
  db: Db,
  userId: Id<"users">,
  rows: number,
): Promise<number> => {
  const found = await db
    .query("photoFavorites")
    .withIndex("by_user_taken", (q) => q.eq("userId", userId))
    .take(rows);

  await Promise.all(found.map(async (row) => db.delete(row._id)));

  return found.length;
};

/** The most photos an album holds. */
export const ALBUM_MAX = 10_000;

/** Makes an empty album of `ownerId`, with the grant that makes them its manager. */
export const makeAlbum = async (
  ctx: Pick<MutationCtx, "db">,
  ownerId: Id<"users">,
  name: string,
): Promise<Id<"photoAlbums">> => {
  const albumId = await ctx.db.insert("photoAlbums", { ownerId });

  await ctx.db.insert("photoAlbumDetails", {
    albumId,
    name,
    count: 0,
    newest: null,
    updatedAt: Date.now(),
  });

  await grantCreator(ctx, { type: "photoAlbum", id: albumId }, ownerId);

  return albumId;
};

type AlbumDetails = Doc<"photoAlbumDetails">;

/** What changes about an album, or null once it is deleted: one index range. */
export const detailsOf = (
  db: DatabaseReader,
  albumId: Id<"photoAlbums">,
): Promise<AlbumDetails | null> =>
  db
    .query("photoAlbumDetails")
    .withIndex("by_album", (q) => q.eq("albumId", albumId))
    .unique();

/** Changes an album's details, unless it is deleted. */
const changeAlbum = async (
  db: Db,
  albumId: Id<"photoAlbums">,
  change: (held: AlbumDetails) => Partial<Omit<WithoutSystemFields<AlbumDetails>, "albumId">>,
): Promise<void> => {
  const held = await detailsOf(db, albumId);

  if (held !== null) await db.patch(held._id, change(held));
};

/** Marks an album as changed now, with another name when one is given. */
export const touchAlbum = async (
  db: Db,
  albumId: Id<"photoAlbums">,
  changes: { readonly name?: string } = {},
): Promise<void> => {
  await changeAlbum(db, albumId, () => ({ ...changes, updatedAt: Date.now() }));
};

/** Deletes an album; its entries, which show nothing without it, are deleted in batches. */
export const deleteAlbum = async (db: Db, albumId: Id<"photoAlbums">): Promise<void> => {
  const details = await detailsOf(db, albumId);

  if (details !== null) await db.delete(details._id);

  await db.delete(albumId);
};

/** A photo's entry in an album, or null: one index range, and at most one row. */
export const entryOf = (
  db: DatabaseReader,
  albumId: Id<"photoAlbums">,
  photoId: Id<"photos">,
): Promise<Doc<"photoAlbumItems"> | null> =>
  db
    .query("photoAlbumItems")
    .withIndex("by_album_photo", (q) => q.eq("albumId", albumId).eq("photoId", photoId))
    .unique();

/** Puts one or more photos that are not in the album into it, and counts them. */
export const addEntries = async (
  db: Db,
  albumId: Id<"photoAlbums">,
  addedBy: Id<"users">,
  photos: ReadonlyArray<Doc<"photos">>,
): Promise<void> => {
  await Promise.all(
    photos.map(async ({ _id, takenAt, tie }) =>
      db.insert("photoAlbumItems", { albumId, photoId: _id, addedBy, takenAt, tie }),
    ),
  );

  const latest = Math.max(...photos.map(({ takenAt }) => takenAt));

  await changeAlbum(db, albumId, ({ count, newest }) => ({
    count: count + photos.length,
    newest: Math.max(newest ?? latest, latest),
    updatedAt: Date.now(),
  }));
};

/**
 * Deletes album entries, takes them off the count of each of their albums still there, and marks
 * those albums as changed now.
 */
export const dropEntries = async (
  db: Db,
  entries: ReadonlyArray<Doc<"photoAlbumItems">>,
): Promise<void> => {
  await Promise.all(entries.map(async (entry) => db.delete(entry._id)));

  const albums = summed(entries.map(({ albumId }) => ({ key: albumId, entry: albumId, by: -1 })));

  await Promise.all(
    albums.map(async ({ entry: albumId, by }) =>
      changeAlbum(db, albumId, (held) => {
        const count = held.count + by;

        if (count < 0) throw new Error(`Album ${albumId} would hold ${count} photos`);

        return { count, updatedAt: Date.now() };
      }),
    ),
  );
};

/**
 * Hands up to `rows` favorites and `rows` album entries of a clip to its photo, which has each at most
 * once, and says whether there may be more. An entry stays the one it was, by when it was made and who
 * made it.
 */
export const carryOver = async (
  db: Db,
  clipId: Id<"photos">,
  photo: Doc<"photos">,
  rows: number,
): Promise<boolean> => {
  const [favorites, entries] = await Promise.all([
    db
      .query("photoFavorites")
      .withIndex("by_photo", (q) => q.eq("photoId", clipId))
      .take(rows),
    db
      .query("photoAlbumItems")
      .withIndex("by_photo", (q) => q.eq("photoId", clipId))
      .take(rows),
  ]);

  const carried = { photoId: photo._id, takenAt: photo.takenAt, tie: photo.tie };

  await Promise.all(
    favorites.map(async (row) =>
      (await isFavorite(db, row.userId, photo._id))
        ? db.delete(row._id)
        : db.patch(row._id, carried),
    ),
  );

  const twice = await Promise.all(
    entries.map(async (entry) => {
      if ((await entryOf(db, entry.albumId, photo._id)) !== null) return [entry];

      await db.patch(entry._id, carried);

      return [];
    }),
  );

  await dropEntries(db, twice.flat());

  return favorites.length === rows || entries.length === rows;
};

/** Which rows copy a photo's date for their order. */
export type DateCopies = "photoFavorites" | "photoAlbumItems";

/** Copies of one photo's date that one call writes. */
const COPIES_BATCH = 100;

/**
 * Writes `photo`'s date to one page of the rows that copied an older one, and answers where the next
 * page starts, or null when none is left.
 */
export const followDate = async (
  db: Db,
  photo: Doc<"photos">,
  table: DateCopies,
  cursor: string | null,
): Promise<string | null> => {
  const options = { numItems: COPIES_BATCH, cursor };

  const page =
    table === "photoFavorites"
      ? await paginate(
          db,
          { table, index: "by_photo", range: (q) => q.eq("photoId", photo._id) },
          options,
        )
      : await paginate(
          db,
          { table, index: "by_photo", range: (q) => q.eq("photoId", photo._id) },
          options,
        );

  await Promise.all(
    page.page.map(async (row) =>
      row.takenAt === photo.takenAt ? null : db.patch(row._id, { takenAt: photo.takenAt }),
    ),
  );

  return page.isDone ? null : page.continueCursor;
};

/** Forgets files of `PHOTOS_DIR` that were deleted, or that a photo names after all. */
export const dropGarbage = async (
  db: Db,
  ids: ReadonlyArray<Id<"photoGarbage">>,
): Promise<void> => {
  await Promise.all(ids.map(async (id) => ((await db.get(id)) === null ? null : db.delete(id))));
};

/** The most photos one call of `dropPhotos` takes. */
export const DROPPED_MAX = 100;

/**
 * Favorites, and album entries, that one call deletes of each photo it drops. An entry costs up to
 * three index ranges with its album's count, so `DROPPED_MAX` photos stay well within Convex's 4,096
 * a call (ADR 0013), even with each entry in an album of its own.
 */
const ROWS_PER_DROP = 5;

/** What one call of `dropPhotos` did. */
export interface Dropped extends Pick<Moved, "added" | "removed"> {
  /** Whether every photo it was given is gone; one left has rows for another call. */
  readonly done: boolean;
}

/**
 * Deletes up to `DROPPED_MAX` photos, the clips that go with them (`clipsWith`), and what points at
 * them: favorites, and entries in albums. A photo with more of either than one call deletes is
 * `purging` until the calls after this one have deleted them, so no read shows it meanwhile, and a
 * call that is run again goes on from there.
 */
export const dropPhotos = async (
  ctx: WriteCtx,
  given: ReadonlyArray<Doc<"photos">>,
): Promise<Dropped> => {
  const photos = [...given, ...(await clipsWith(ctx.db, given))];

  const drained = await Promise.all(
    photos.map(async (photo) => {
      const [favorites, entries] = await Promise.all([
        ctx.db
          .query("photoFavorites")
          .withIndex("by_photo", (q) => q.eq("photoId", photo._id))
          .take(ROWS_PER_DROP),
        ctx.db
          .query("photoAlbumItems")
          .withIndex("by_photo", (q) => q.eq("photoId", photo._id))
          .take(ROWS_PER_DROP),
      ]);

      await Promise.all(favorites.map(async (row) => ctx.db.delete(row._id)));

      return {
        photo,
        entries,
        empty: favorites.length < ROWS_PER_DROP && entries.length < ROWS_PER_DROP,
      };
    }),
  );

  await dropEntries(
    ctx.db,
    drained.flatMap((one) => one.entries),
  );

  const gone = drained.filter((one) => one.empty);
  const left = drained.filter((one) => !one.empty);

  const { added, removed } = await movePhotos(ctx, [
    ...gone.map(({ photo }): PhotoMove => ({ before: photo, after: null })),
    ...left.map(({ photo }): PhotoMove => ({ before: photo, after: purged(photo) })),
  ]);

  return {
    added,
    removed,
    done: left.length === 0,
  };
};
