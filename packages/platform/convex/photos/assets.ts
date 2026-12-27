import { register } from "../../commands/photos/assets";
import type { Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { contributors } from "../core/lib/contributors";
import { fail } from "../core/lib/errors";
import { reachOf } from "../core/permissions/grants";
import type { Principal } from "../core/permissions/policy";
import { placesOf, requirePhoto, requirePhotos, selection, views } from "./access";
import type { Place } from "./access";
import { lendingFor } from "./lending";
import { archived, isVaultPhoto, keepable, restored, trashTime, trashed } from "./life";
import type { Change, VaultPhoto } from "./life";
import { tileFor } from "./present";
import { fileSeals } from "./renditions";
import { goesAt, trashClockOf } from "./trashClock";
import { addFavorite, dropFavorite, movePhotos, trashNow, trashStateOf } from "./write";
import type { PhotoMove } from "./write";

/**
 * Changes the shelf of each photo of a selection, all of them or none. A photo already where it is
 * going is left as it is, so a call made twice changes nothing more.
 */
const reshelve = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  caller: Principal,
  photoIds: ReadonlyArray<Id<"photos">>,
  change: (photo: VaultPhoto, place: Place) => Change,
): Promise<null> => {
  const found = await requirePhotos(ctx.db, caller, "edit", photoIds);

  const moves = found.flatMap(({ photo, place }): ReadonlyArray<PhotoMove> => {
    if (!isVaultPhoto(photo)) {
      return fail("forbidden", "A photo library shows its folder as it is; change the files there");
    }

    const changed = change(photo, place);

    if (changed.kind === "refused") return fail("conflict", changed.because);

    return changed.kind === "same" ? [] : [{ before: photo, after: changed.fields }];
  });

  await movePhotos(ctx, moves);

  return null;
};

const shownPlace = (place: Place) =>
  place.kind === "vault"
    ? { kind: place.kind, id: place.doc._id }
    : { kind: place.kind, id: place.doc._id, name: place.doc.name };

/**
 * A photo the caller sees only through an album, or null when it is not lent to them there: what a
 * grid shows of it, a video's copy, and whose it is. Its name, camera, and place, and the file that
 * holds them, stay with its owner (ADR 0032).
 */
const lentPhoto = async (
  db: DatabaseReader,
  caller: Caller,
  photoId: Id<"photos">,
  albumId: Id<"photoAlbums">,
) => {
  const reach = await reachOf(db, caller);
  const places = placesOf(db, reach);
  const photo = await db.get(photoId);

  if (photo === null || views(caller, await places(photo.place))) return null;

  const entry = await lendingFor(db, reach, places).lentIn(albumId, photo);

  if (entry === null) return null;

  const [tile, { play }, addedBy] = await Promise.all([
    tileFor(db, caller, photo),
    fileSeals(caller.sessionId, photo),
    contributors(db)(entry.addedBy),
  ]);

  return {
    ...tile,
    seenIn: "album" as const,
    seals: { ...tile.seals, play, original: null },
    addedBy,
  };
};

export const { get, archive, trash, restore, favorite } = register({
  get: async (ctx, { photoId, albumId }, caller) => {
    const lent = albumId === undefined ? null : await lentPhoto(ctx.db, caller, photoId, albumId);

    if (lent !== null) return lent;

    const { photo, place } = await requirePhoto(ctx.db, caller, "view", photoId);

    if (photo.shelf === "purging") return fail("not_found", "No such photo");

    const [tile, files] = await Promise.all([
      tileFor(ctx.db, caller, photo),
      fileSeals(caller.sessionId, photo),
    ]);

    return {
      ...tile,
      seenIn: "place" as const,
      seals: { ...tile.seals, ...files },
      shelf: photo.shelf,
      goesAt:
        photo.shelf === "trash" && place.kind === "vault"
          ? goesAt(trashClockOf(await trashStateOf(ctx.db), place.doc), photo.trashedAt)
          : null,
      name: photo.name,
      bytes: photo.bytes,
      takenOffset: photo.takenOffset,
      takenFrom: photo.takenFrom,
      camera: photo.camera,
      position: photo.position,
      place: shownPlace(place),
    };
  },
  archive: (ctx, { photoIds, archived: into }, caller) => {
    const now = Date.now();

    return reshelve(ctx, caller, photoIds, (photo) => archived(photo, into, now));
  },
  trash: async (ctx, { photoIds }, caller) => {
    const now = await trashNow(ctx);

    return reshelve(ctx, caller, photoIds, (photo, place) =>
      trashed(photo, place.kind === "vault" ? trashTime(place.doc, now) : now),
    );
  },
  restore: (ctx, { photoIds }, caller) => reshelve(ctx, caller, photoIds, restored),
  favorite: async (ctx, { photoIds, favorite: wanted }, caller) => {
    // Taking out one's own favorite needs no sight of the photo, which may have stopped being
    // shared.
    if (!wanted) {
      await Promise.all(
        selection(photoIds).map(async (id) => dropFavorite(ctx.db, caller.userId, id)),
      );

      return null;
    }

    const found = await requirePhotos(ctx.db, caller, "play", photoIds);

    if (!found.every(({ photo }) => keepable(photo))) {
      return fail(
        "conflict",
        "Only a photo that is ready, and not missing or in the trash, can be a favorite",
      );
    }

    await Promise.all(found.map(async ({ photo }) => addFavorite(ctx.db, caller.userId, photo)));

    return null;
  },
});
