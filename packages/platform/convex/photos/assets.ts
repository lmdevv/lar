import { register } from "../../commands/photos/assets";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { fail } from "../core/lib/errors";
import type { Principal } from "../core/permissions/policy";
import { requirePhoto, requirePhotos, selection } from "./access";
import type { Place } from "./access";
import { archived, isVaultPhoto, restored, trashed } from "./life";
import type { Change, VaultPhoto } from "./life";
import { tileFor } from "./present";
import { fileSeals } from "./renditions";
import { addFavorite, dropFavorite, movePhotos } from "./write";
import type { PhotoMove } from "./write";

/**
 * Changes the shelf of each photo of a selection, all of them or none. A photo already where it is
 * going is left as it is, so a call made twice changes nothing more.
 */
const reshelve = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  caller: Principal,
  photoIds: ReadonlyArray<Id<"photos">>,
  change: (photo: VaultPhoto) => Change,
): Promise<null> => {
  const found = await requirePhotos(ctx.db, caller, "edit", photoIds);

  const moves = found.flatMap(({ photo }): ReadonlyArray<PhotoMove> => {
    if (!isVaultPhoto(photo)) {
      return fail("forbidden", "A photo library shows its folder as it is; change the files there");
    }

    const changed = change(photo);

    if (changed.kind === "refused") return fail("conflict", changed.because);

    return changed.kind === "same" ? [] : [{ before: photo, after: changed.fields }];
  });

  await movePhotos(ctx, moves);

  return null;
};

/** Whether a photo can be made a favorite: read by the server, and somewhere a list shows it. */
const favorable = (photo: Doc<"photos">): boolean =>
  photo.state === "ready" && (photo.shelf === "timeline" || photo.shelf === "archive");

const shownPlace = (place: Place) =>
  place.kind === "vault"
    ? { kind: place.kind, id: place.doc._id }
    : { kind: place.kind, id: place.doc._id, name: place.doc.name };

export const { get, archive, trash, restore, favorite } = register({
  get: async (ctx, { photoId }, caller) => {
    const { photo, place } = await requirePhoto(ctx.db, caller, "view", photoId);

    if (photo.shelf === "purging") return fail("not_found", "No such photo");

    const [tile, files] = await Promise.all([
      tileFor(ctx.db, caller, photo),
      fileSeals(caller.sessionId, photo),
    ]);

    return {
      ...tile,
      seals: { ...tile.seals, ...files },
      shelf: photo.shelf,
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
  trash: (ctx, { photoIds }, caller) => {
    const now = Date.now();

    return reshelve(ctx, caller, photoIds, (photo) => trashed(photo, now));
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

    if (!found.every(({ photo }) => favorable(photo))) {
      return fail(
        "conflict",
        "Only a photo that is ready, and not missing or in the trash, can be a favorite",
      );
    }

    await Promise.all(found.map(async ({ photo }) => addFavorite(ctx.db, caller.userId, photo)));

    return null;
  },
});
