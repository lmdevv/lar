import { photoKindOf } from "@lar-media/contracts/photos";
import { sizeText } from "@lar-media/contracts/size-text";
import { v } from "convex/values";
import type { Infer } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { leaseAnswer, withJobLease } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import type { JobCtx } from "../core/jobs/store";
import { fail } from "../core/lib/errors";
import { inOrder } from "../core/lib/inOrder";
import { paginate } from "../core/lib/paginate";
import { serverMutation } from "../core/lib/serverFacing";
import { nullable } from "../movies/validators";
import { fieldsOf, isVaultPhoto, nothingRead, restored } from "./life";
import type { PhotoFields, VaultPhoto } from "./life";
import { shownBy } from "./live";
import { readPhotos } from "./queue";
import { OPEN_MAX, isRepair, limitOf, openUploads, photoWith, usedBytes } from "./room";
import {
  addUpload,
  dropUpload,
  makeVault,
  movePhotos,
  renewUpload,
  settleUpload,
  vaultOf,
} from "./write";
import type { NewPhoto, PhotoMove, Receipt } from "./write";

/**
 * What the server's upload routes call (ADR 0032). The server holds the bytes and says how many
 * there are; the core says whose an upload is, what the vault has already, and what becomes of it.
 * The server checks the caller's session and scope and names them by `userId`, and every call here
 * decides for itself that the upload is theirs.
 *
 * The server makes one of these decisions at a time (`PhotoUploads`), so what it saw on the disk
 * holds until the core has answered.
 */

const HOUR_MS = 60 * 60 * 1000;

const DAY_MS = 24 * HOUR_MS;

/** How long an unfinished upload waits after its last use, at the least. */
const WAITS_MS = DAY_MS;

/** An upload in use is renewed once an hour, not on every chunk, so it is given that much more. */
const RENEWED_FOR_MS = WAITS_MS + HOUR_MS;

/** How long the receipt of an upload that is done is kept. */
const RECEIPT_MS = 7 * DAY_MS;

/** Receipts one call forgets, and expired uploads one sweep settles. */
const EXPIRED_PAGE = 100;

const NO_UPLOAD = "No such upload; start it again";

/** An upload as the server finds its files. */
const uploadFile = v.object({
  uploadId: v.id("photoUploads"),
  vaultId: v.id("photoVaults"),
  name: v.string(),
  bytes: v.number(),
  sha256: nullable(v.string()),
});

const fileOf = (upload: Doc<"photoUploads">): Infer<typeof uploadFile> => ({
  uploadId: upload._id,
  vaultId: upload.vaultId,
  name: upload.name,
  bytes: upload.bytes,
  sha256: upload.sha256,
});

/** An original of the vault by what names its file, for the server to look whether it is whole. */
const match = v.object({
  uploadId: v.string(),
  vaultId: v.id("photoVaults"),
  name: v.string(),
  bytes: v.number(),
});

/** What the server found of a `match`: all of its bytes, or not. */
const checked = v.object({ uploadId: v.string(), whole: v.boolean() });

const receipt = v.object({
  kind: v.literal("done"),
  photoId: v.id("photos"),
  had: v.boolean(),
  restored: v.boolean(),
});

const matchOf = ({ source, place, name, bytes }: VaultPhoto): Infer<typeof match> => ({
  uploadId: source.uploadId,
  vaultId: place,
  name,
  bytes,
});

/** The person's upload, or a refusal that does not say whether it is someone else's. */
const uploadOf = async (
  db: DatabaseReader,
  userId: Id<"users">,
  uploadId: string,
): Promise<Doc<"photoUploads">> => {
  const id = db.normalizeId("photoUploads", uploadId);
  const upload = id === null ? null : await db.get(id);
  const vault = upload === null ? null : await db.get(upload.vaultId);

  return upload === null || vault?.ownerId !== userId ? fail("not_found", NO_UPLOAD) : upload;
};

/** Reads a photo's original from the start, as one that never failed. */
const again = (photo: PhotoFields): PhotoFields => ({
  ...photo,
  state: "processing",
  tries: 0,
  play: null,
});

/** Whether every try at a photo, or at its video's copy, failed. */
const isFailed = ({ state, play }: PhotoFields): boolean => state === "failed" || play === "failed";

/** What sending the file of a photo again does to where it is. */
interface Rescue {
  /** The photo that shows the file: a Live Photo for its clip. The answer names it. */
  readonly photoId: Id<"photos">;
  /** Whether that photo comes out of the trash. */
  readonly restored: boolean;
  /** The file's own photo as it is then. */
  readonly fields: PhotoFields;
  /** The move that takes a Live Photo out of the trash as its clip is sent. */
  readonly also: ReadonlyArray<PhotoMove>;
}

const rescueOf = async (db: DatabaseReader, photo: VaultPhoto): Promise<Rescue> => {
  const shown = await shownBy(db, photo);

  if (!isVaultPhoto(shown)) throw new Error("The clip of a vault is of a photo there");

  const change = restored(shown);
  const isOwn = shown._id === photo._id;

  return {
    photoId: shown._id,
    restored: change.kind === "to",
    fields: isOwn && change.kind === "to" ? change.fields : fieldsOf(photo),
    also: !isOwn && change.kind === "to" ? [{ before: shown, after: change.fields }] : [],
  };
};

/**
 * What sending a file the vault has does for its photo: takes it out of the trash, and has it read
 * again when every try at it or at its video's copy failed, since no scan covers a vault. Either file
 * of a Live Photo takes the photo out.
 */
const takeBack = async (ctx: JobCtx, photo: VaultPhoto): Promise<Receipt> => {
  const { photoId, restored: rescued, fields, also } = await rescueOf(ctx.db, photo);

  if (isFailed(photo)) {
    await readPhotos(ctx, [{ before: photo, after: again(fields) }], { also });
  } else if (rescued) {
    await movePhotos(ctx, also.length > 0 ? also : [{ before: photo, after: fields }]);
  }

  return { kind: "done", photoId, had: true, restored: rescued };
};

/** Uses an upload, which then waits `WAITS_MS` more. */
const renewed = async (
  db: MutationCtx["db"],
  upload: Doc<"photoUploads">,
  now = Date.now(),
): Promise<void> => {
  if (upload.expiresAt < now + WAITS_MS) await renewUpload(db, upload, now + RENEWED_FOR_MS);
};

/** An unfinished upload's bytes that are on the server's disk. */
const part = v.object({ uploadId: v.string(), bytes: v.number() });

/**
 * The bytes every unfinished upload is still to bring, whoever's it is, given what the disk has. A
 * part of no unfinished upload counts for nothing: it takes room, and nobody brings the rest. This
 * reads each unfinished upload of the household, which `OPEN_MAX` a vault bounds.
 */
const stillToCome = async (
  db: DatabaseReader,
  parts: ReadonlyArray<Infer<typeof part>>,
): Promise<number> => {
  const arrived = new Map(parts.map(({ uploadId, bytes }) => [uploadId, bytes]));

  const open = await db
    .query("photoUploads")
    .withIndex("by_state_expiry", (q) => q.eq("state.kind", "open"))
    .collect();

  return open.reduce(
    (sum, { _id, bytes }) => sum + Math.max(bytes - (arrived.get(_id) ?? 0), 0),
    0,
  );
};

/** Whether a vault has photos in its trash: one row of a month's count there. */
const hasTrash = async (db: DatabaseReader, vaultId: Id<"photoVaults">): Promise<boolean> =>
  (await db
    .query("photoMonths")
    .withIndex("by_place_shelf_month", (q) => q.eq("place", vaultId).eq("shelf", "trash"))
    .first()) !== null;

/** Why a file of `bytes` does not fit in a person's limit, as they read it, and what may help. */
const refusalOf = async (
  db: DatabaseReader,
  vault: Doc<"photoVaults"> | null,
  limit: number,
  bytes: number,
): Promise<string> => {
  if (limit === 0) return "You can't add photos: your limit is 0.";

  const refusal = `This doesn't fit in the ${sizeText(limit)} your photos may take.`;

  // A file larger than the limit fits in no vault, however empty.
  return bytes <= limit && vault !== null && (await hasTrash(db, vault._id))
    ? `${refusal} Empty your trash to make room.`
    : refusal;
};

/**
 * Refuses a new file of `bytes` that does not fit in the person's limit, if they have one, beside
 * what their vault holds and its `unfinished` uploads.
 */
const requireWithinLimit = async (
  db: DatabaseReader,
  userId: Id<"users">,
  vault: Doc<"photoVaults"> | null,
  unfinished: ReadonlyArray<Doc<"photoUploads">>,
  bytes: number,
): Promise<void> => {
  const limit = limitOf(await db.get(userId));

  if (limit === null) return;

  const used = vault === null ? 0 : await usedBytes(db, vault._id, unfinished);

  if (used + bytes > limit) fail("conflict", await refusalOf(db, vault, limit, bytes));
};

/**
 * Starts an upload into the person's vault, which it makes on their first. `free` is what the disk
 * has beyond what is left free, and `parts` what is on it of uploads.
 *
 * - `check`: the vault has a photo with the file's hash. The server is to say in `checked` whether
 *   its original is whole. It need not ask again when that is whole and the photo is `settled`:
 *   there is nothing to take back.
 * - `have`: it is. The photo is taken back as `takeBack` says.
 * - `send`: the server is to take the bytes; for a file with the hash of an unfinished upload, that
 *   one goes on.
 * - `full`: the file does not fit on the disk beside the unfinished uploads.
 *
 * A new file that does not fit in the person's limit fails `conflict`, which says whose limit it is.
 * One that is to take the place of a lost original always fits: the vault counts it already. It has
 * that original's size, and one that names another is a new file here.
 */
export const start = serverMutation({
  args: {
    userId: v.id("users"),
    name: v.string(),
    bytes: v.number(),
    sha256: nullable(v.string()),
    modifiedAt: v.number(),
    checked: nullable(checked),
    free: v.number(),
    parts: v.array(part),
  },
  returns: v.union(
    v.object({
      kind: v.literal("check"),
      match,
      photoId: v.id("photos"),
      settled: v.boolean(),
    }),
    v.object({ kind: v.literal("have"), photoId: v.id("photos"), restored: v.boolean() }),
    v.object({ kind: v.literal("send"), upload: uploadFile }),
    v.object({ kind: v.literal("full") }),
  ),
  handler: async (ctx, { userId, checked: found, free, parts, ...file }) => {
    if (photoKindOf(file.name) === null) {
      return fail("invalid_args", "Lar keeps photos and videos, and this is neither by its name");
    }

    const vault = await vaultOf(ctx.db, userId);

    const photo =
      vault === null || file.sha256 === null
        ? null
        : await photoWith(ctx.db, vault._id, file.sha256);

    if (photo !== null && photo.source.uploadId !== found?.uploadId) {
      const { photoId, restored: rescued } = await rescueOf(ctx.db, photo);

      return {
        kind: "check" as const,
        match: matchOf(photo),
        photoId,
        settled: !rescued && !isFailed(photo),
      };
    }

    if (photo !== null && found?.whole === true) {
      const { photoId, restored: rescued } = await takeBack(ctx, photo);

      return { kind: "have" as const, photoId, restored: rescued };
    }

    const unfinished = vault === null ? [] : await openUploads(ctx.db, vault._id);

    const same = unfinished.find(
      (one) => one.sha256 !== null && one.sha256 === file.sha256 && one.bytes === file.bytes,
    );

    if (same !== undefined) {
      await renewed(ctx.db, same);

      return { kind: "send" as const, upload: fileOf(same) };
    }

    if (unfinished.length === OPEN_MAX) {
      return fail(
        "conflict",
        `You have ${OPEN_MAX} unfinished uploads. Upload those files again to finish them, or wait a day until they are gone.`,
      );
    }

    if (!isRepair(photo, file.bytes)) {
      await requireWithinLimit(ctx.db, userId, vault, unfinished, file.bytes);
    }

    if ((await stillToCome(ctx.db, parts)) + file.bytes > free) return { kind: "full" as const };

    const uploadId = await addUpload(ctx.db, {
      ...file,
      vaultId: await makeVault(ctx, userId),
      expiresAt: Date.now() + RENEWED_FOR_MS,
      state: { kind: "open" },
    });

    const upload = await ctx.db.get(uploadId);

    if (upload === null) throw new Error("An upload is there once it is added");

    return { kind: "send" as const, upload: fileOf(upload) };
  },
});

/**
 * The person's upload, to go on with, or its receipt and size when it is done. Using it renews it. `match` is
 * the original the vault has of the hash the client gave, for the end of the upload.
 */
export const open = serverMutation({
  args: { userId: v.id("users"), uploadId: v.string() },
  returns: v.union(
    v.object({ kind: v.literal("open"), upload: uploadFile, match: nullable(match) }),
    receipt.extend({ bytes: v.number() }),
  ),
  handler: async (ctx, { userId, uploadId }) => {
    const upload = await uploadOf(ctx.db, userId, uploadId);

    if (upload.state.kind === "done") return { ...upload.state, bytes: upload.bytes };

    await renewed(ctx.db, upload);

    const photo =
      upload.sha256 === null ? null : await photoWith(ctx.db, upload.vaultId, upload.sha256);

    return {
      kind: "open" as const,
      upload: fileOf(upload),
      match: photo === null ? null : matchOf(photo),
    };
  },
});

/** An upload's photo before the server has read it, by the date its file was last changed. */
const fresh = (upload: Doc<"photoUploads">, sha256: string): NewPhoto => {
  const kind = photoKindOf(upload.name);

  if (kind === null) throw new Error("An upload is of a photo or a video");

  return {
    kind,
    state: "processing",
    ...nothingRead(upload.modifiedAt),
    name: upload.name,
    bytes: upload.bytes,
    place: upload.vaultId,
    source: { kind: "upload", uploadId: upload._id, sha256 },
    shelf: "timeline",
    clip: null,
  };
};

/** Puts an upload's file in the place of a photo's original that is gone or cut short. */
const repair = async (
  ctx: JobCtx,
  photo: VaultPhoto,
  upload: Doc<"photoUploads">,
  sha256: string,
): Promise<Receipt> => {
  const { photoId, restored: rescued, fields, also } = await rescueOf(ctx.db, photo);

  if (!isVaultPhoto(fields)) throw new Error("A vault's photo stays one");

  const after = again({
    ...fields,
    name: upload.name,
    bytes: upload.bytes,
    source: { kind: "upload", uploadId: upload._id, sha256 },
  });

  await readPhotos(ctx, [{ before: photo, after }], { also });

  return { kind: "done", photoId, had: false, restored: rescued };
};

/**
 * Makes a photo of an upload that hashes to `sha256`, and queues its reading. Asked again it answers
 * the same, from the receipt.
 *
 * A vault that has the photo keeps the one it has when the server found its original whole, and the
 * upload's own files become garbage. Otherwise the upload's file, which the server has put in its
 * place among the originals, becomes the photo's.
 *
 * `checked` is what the server found of the original the vault has. When that is no longer the
 * photo's, or there is none, nothing is written: the answer is `check` with the one to look at.
 */
export const commit = serverMutation({
  args: {
    userId: v.id("users"),
    uploadId: v.string(),
    sha256: v.string(),
    checked: nullable(checked),
  },
  returns: v.union(v.object({ kind: v.literal("check"), match: nullable(match) }), receipt),
  handler: async (ctx, { userId, uploadId, sha256, checked: found }) => {
    const upload = await uploadOf(ctx.db, userId, uploadId);

    if (upload.state.kind === "done") return upload.state;

    const photo = await photoWith(ctx.db, upload.vaultId, sha256);

    if ((photo?.source.uploadId ?? null) !== (found?.uploadId ?? null)) {
      return { kind: "check" as const, match: photo === null ? null : matchOf(photo) };
    }

    const settled = async (): Promise<Receipt> => {
      if (photo !== null) {
        return found?.whole === true ? takeBack(ctx, photo) : repair(ctx, photo, upload, sha256);
      }

      const { inserted } = await readPhotos(ctx, [{ before: null, after: fresh(upload, sha256) }]);
      const [photoId] = inserted;

      if (photoId === undefined) throw new Error("A new photo has an ID");

      return { kind: "done", photoId, had: false, restored: false };
    };

    const done = await settled();

    await settleUpload(ctx.db, upload, done, Date.now() + RECEIPT_MS);

    return done;
  },
});

/**
 * Forgets the person's unfinished upload, whose files become garbage, or answers what it came to
 * when it is done.
 */
export const cancel = serverMutation({
  args: { userId: v.id("users"), uploadId: v.string() },
  returns: v.union(v.object({ kind: v.literal("cancelled") }), receipt),
  handler: async (ctx, { userId, uploadId }) => {
    const upload = await uploadOf(ctx.db, userId, uploadId);

    if (upload.state.kind === "done") return upload.state;

    await dropUpload(ctx.db, upload);

    return { kind: "cancelled" as const };
  },
});

const expired = (db: DatabaseReader, kind: "open" | "done", now: number) =>
  db
    .query("photoUploads")
    .withIndex("by_state_expiry", (q) => q.eq("state.kind", kind).lt("expiresAt", now))
    .take(EXPIRED_PAGE);

/** Whether an unfinished upload expired, which the server is to settle. */
export const anyExpired = async (db: DatabaseReader, now: number): Promise<boolean> =>
  (await expired(db, "open", now)).length > 0;

/**
 * A page of the unfinished uploads that expired by `before`, from `cursor`, for the server to finish
 * or have forgotten. One it can do neither with stays, and the pages after it come all the same.
 */
export const due = serverMutation({
  args: { lease, before: v.number(), cursor: nullable(v.string()) },
  returns: leaseAnswer(
    v.object({
      uploads: v.array(v.object({ userId: v.id("users"), upload: uploadFile })),
      continueCursor: v.string(),
      isDone: v.boolean(),
    }),
  ),
  handler: (ctx, { lease: held, before, cursor }) =>
    withJobLease(ctx, ["photos.sweep"], held, async () => {
      const found = await paginate(
        ctx.db,
        {
          table: "photoUploads",
          index: "by_state_expiry",
          range: (q) => q.eq("state.kind", "open").lt("expiresAt", before),
        },
        { numItems: EXPIRED_PAGE, cursor },
      );

      const owned = await Promise.all(
        found.page.map(async (upload) => ({ upload, vault: await ctx.db.get(upload.vaultId) })),
      );

      return {
        outcome: "held" as const,
        value: {
          uploads: owned.flatMap(({ upload, vault }) =>
            vault === null ? [] : [{ userId: vault.ownerId, upload: fileOf(upload) }],
          ),
          continueCursor: found.continueCursor,
          isDone: found.isDone,
        },
      };
    }),
});

/** Forgets an unfinished upload, whose files become garbage, unless it was used since it expired. */
export const drop = serverMutation({
  args: { lease, uploadId: v.id("photoUploads") },
  returns: leaseAnswer(v.null()),
  handler: (ctx, { lease: held, uploadId }) =>
    withJobLease(ctx, ["photos.sweep"], held, async () => {
      const upload = await ctx.db.get(uploadId);

      if (upload?.state.kind === "open" && upload.expiresAt < Date.now()) {
        await dropUpload(ctx.db, upload);
      }

      return { outcome: "held" as const, value: null };
    }),
});

/** Forgets the receipts that expired, a page at a time. */
export const forget = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const receipts = await expired(ctx.db, "done", Date.now());

    await inOrder(receipts, (upload) => dropUpload(ctx.db, upload));

    if (receipts.length === EXPIRED_PAGE) {
      await ctx.scheduler.runAfter(0, internal.photos.uploads.forget, {});
    }

    return null;
  },
});
