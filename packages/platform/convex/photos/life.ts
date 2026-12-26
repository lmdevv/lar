import type { WithoutSystemFields } from "convex/server";

import type { Doc } from "../_generated/dataModel";

/** A photo's fields as a row holds them. */
export type PhotoFields = WithoutSystemFields<Doc<"photos">>;

/** A photo in someone's vault, whose original Lar keeps. */
export type VaultPhoto = Extract<Doc<"photos">, { readonly source: { readonly kind: "upload" } }>;

/** The shelves that hold photos; `purging` is where a photo is while it is deleted. */
export type CountedShelf = Exclude<PhotoFields["shelf"], "purging">;

// SAFETY: a type predicate, not checked by the compiler. Every variant of a photo names one kind of
// source, so a photo whose source is an upload is one of the variants whose source is an upload.
/** Whether a photo is in a vault, not a library. */
export const isVaultPhoto = <Photo extends PhotoFields>(
  photo: Photo,
): photo is Extract<Photo, { readonly source: { readonly kind: "upload" } }> =>
  photo.source.kind === "upload";

/** What the server read of a photo, which a change of shelf keeps. */
const readOf = (photo: Doc<"photos">) => ({
  tie: photo.tie,
  kind: photo.kind,
  state: photo.state,
  takenAt: photo.takenAt,
  takenOffset: photo.takenOffset,
  takenFrom: photo.takenFrom,
  name: photo.name,
  bytes: photo.bytes,
  width: photo.width,
  height: photo.height,
  durationMs: photo.durationMs,
  blur: photo.blur,
  version: photo.version,
  camera: photo.camera,
  position: photo.position,
});

const inVault = (photo: VaultPhoto) => ({
  ...readOf(photo),
  place: photo.place,
  source: photo.source,
});

/** A photo as it is while what points at it is deleted: on no shelf a read lists or counts. */
export const purged = (photo: Doc<"photos">): PhotoFields =>
  isVaultPhoto(photo)
    ? { ...inVault(photo), shelf: "purging" }
    : { ...readOf(photo), place: photo.place, source: photo.source, shelf: "purging" };

/**
 * What a change of shelf makes of a photo in a vault: the fields it moves to, `same` when it is
 * there already, or why it cannot go there from where it is.
 */
export type Change =
  | { readonly kind: "to"; readonly fields: PhotoFields }
  | { readonly kind: "same" }
  | { readonly kind: "refused"; readonly because: string };

const SAME: Change = { kind: "same" };

const to = (fields: PhotoFields): Change => ({ kind: "to", fields });

/** Into the archive or, with `archived` false, back to the timeline; never from the trash. */
export const archived = (photo: VaultPhoto, into: boolean, now: number): Change => {
  if (photo.shelf === "trash") {
    return { kind: "refused", because: "Restore a photo from the trash before you archive it" };
  }

  if (into && photo.shelf === "timeline") {
    return to({ ...inVault(photo), shelf: "archive", archivedAt: now });
  }

  return !into && photo.shelf === "archive" ? to({ ...inVault(photo), shelf: "timeline" }) : SAME;
};

/** Into the trash, remembering whether it was archived. */
export const trashed = (photo: VaultPhoto, now: number): Change => {
  if (photo.shelf === "timeline" || photo.shelf === "archive") {
    return to({
      ...inVault(photo),
      shelf: "trash",
      trashedAt: now,
      archivedAt: photo.shelf === "archive" ? photo.archivedAt : null,
    });
  }

  return SAME;
};

/** Out of the trash, to the shelf it was trashed from. */
export const restored = (photo: VaultPhoto): Change => {
  if (photo.shelf !== "trash") return SAME;

  return to(
    photo.archivedAt === null
      ? { ...inVault(photo), shelf: "timeline" }
      : { ...inVault(photo), shelf: "archive", archivedAt: photo.archivedAt },
  );
};
