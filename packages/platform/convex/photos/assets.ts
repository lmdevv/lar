import { register } from "../../commands/photos/assets";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { contributors } from "../core/lib/contributors";
import { fail } from "../core/lib/errors";
import { reachOf } from "../core/permissions/grants";
import type { Principal } from "../core/permissions/policy";
import { ownVault, placesOf, requirePhoto, requirePhotos, selection, views } from "./access";
import type { Place } from "./access";
import { lendingFor } from "./lending";
import { archived, isVaultPhoto, keepable, restored, trashed } from "./life";
import type { Change, VaultPhoto } from "./life";
import { shownBy } from "./live";
import { tileFor } from "./present";
import { fileSeals } from "./renditions";
import { goesAt, trashClockOf } from "./trashClock";
import { addFavorite, dropFavorite, movePhotos, nextTrashTime, trashStateOf } from "./write";

/**
 * Changes the shelf of each photo of a selection, all of them or none, and answers the ones it moved
 * with their shelf now. A photo already where it is going is left as it is, so a call made twice
 * changes nothing more.
 */
const reshelve = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  caller: Principal,
  photoIds: ReadonlyArray<Id<"photos">>,
  change: (photo: VaultPhoto) => Change,
) => {
  const found = await requirePhotos(ctx.db, caller, "edit", photoIds);

  const moves = found.flatMap(({ photo }) => {
    if (!isVaultPhoto(photo)) {
      return fail("forbidden", "A photo library shows its folder as it is; change the files there");
    }

    const changed = change(photo);

    if (changed.kind === "refused") return fail("conflict", changed.because);

    return changed.kind === "same"
      ? []
      : [{ before: photo, after: changed.fields, shelf: changed.shelf }];
  });

  await movePhotos(ctx, moves);

  return moves.map(({ before, shelf }) => ({ id: before._id, shelf }));
};

const shownPlace = (place: Place) =>
  place.kind === "vault"
    ? { kind: place.kind, id: place.doc._id }
    : { kind: place.kind, id: place.doc._id, name: place.doc.name };

/** The clip of a Live Photo, whose own row says what there is of it; null for any other photo. */
const clipOf = async (
  db: DatabaseReader,
  { sessionId }: Caller,
  photo: Pick<Doc<"photos">, "clip">,
) => {
  const clip = photo.clip === null ? null : await db.get(photo.clip);

  if (clip === null) return null;

  const { _id: id, version, durationMs, name, bytes } = clip;

  return { id, version, durationMs, name, bytes, seals: await fileSeals(sessionId, clip) };
};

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

  const [tile, { play }, clip, addedBy] = await Promise.all([
    tileFor(db, caller, { photo, sight: "album" }),
    fileSeals(caller.sessionId, photo),
    clipOf(db, caller, photo),
    contributors(db)(entry.addedBy),
  ]);

  return {
    ...tile,
    seenIn: "album" as const,
    seals: { ...tile.seals, play, original: null },
    clip:
      clip === null
        ? null
        : {
            id: clip.id,
            version: clip.version,
            durationMs: clip.durationMs,
            seals: { play: clip.seals.play, original: null },
          },
    addedBy,
  };
};

/** Whether an album shows the caller a photo that they see in its place. */
const albumShows = async (
  db: DatabaseReader,
  caller: Caller,
  photo: Doc<"photos">,
  albumId: Id<"photoAlbums">,
): Promise<boolean> => {
  const reach = await reachOf(db, caller);

  return lendingFor(db, reach, placesOf(db, reach)).showsIn(albumId, photo);
};

export const { get, archive, trash, restore, favorite } = register({
  get: async (ctx, { photoId: asked, albumId }, caller) => {
    const file = await ctx.db.get(asked);
    // A video that became the clip of a Live Photo is asked for by who had it open, or uploaded it.
    const photoId = file === null ? asked : (await shownBy(ctx.db, file))._id;
    const lent = albumId === undefined ? null : await lentPhoto(ctx.db, caller, photoId, albumId);

    if (lent !== null) return lent;

    const { photo, place } = await requirePhoto(ctx.db, caller, "view", photoId);

    const [tile, files, clip, inAlbum] = await Promise.all([
      tileFor(ctx.db, caller, { photo, sight: "place" }),
      fileSeals(caller.sessionId, photo),
      clipOf(ctx.db, caller, photo),
      albumId !== undefined && albumShows(ctx.db, caller, photo, albumId),
    ]);

    return {
      ...tile,
      seenIn: "place" as const,
      inAlbum,
      seals: { ...tile.seals, ...files },
      clip,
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
  trash: async (ctx, { photoIds, from }, caller) => {
    // The photos of anyone else's vault, or of a library, are refused before the time matters.
    const vault = await ownVault(ctx.db, caller, "edit");
    const now = vault === null ? Date.now() : await nextTrashTime(ctx, vault);

    return reshelve(ctx, caller, photoIds, (photo) => trashed(photo, now, from));
  },
  restore: (ctx, { photoIds }, caller) => reshelve(ctx, caller, photoIds, restored),
  favorite: async (ctx, { photoIds, favorite: wanted }, caller) => {
    // Taking out one's own favorite needs no sight of the photo, which may have stopped being
    // shared.
    if (!wanted) {
      const dropped = await Promise.all(
        selection(photoIds).map(async (id) =>
          (await dropFavorite(ctx.db, caller.userId, id)) ? [id] : [],
        ),
      );

      return dropped.flat();
    }

    const found = await requirePhotos(ctx.db, caller, "play", photoIds);

    if (!found.every(({ photo }) => keepable(photo))) {
      return fail(
        "conflict",
        "Only a photo that is ready, and not missing or in the trash, can be a favorite",
      );
    }

    const added = await Promise.all(
      found.map(async ({ photo }) =>
        (await addFavorite(ctx.db, caller.userId, photo)) ? [photo._id] : [],
      ),
    );

    return added.flat();
  },
});
