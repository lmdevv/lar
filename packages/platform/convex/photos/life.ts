import type { WithoutSystemFields } from "convex/server";

import type { Doc } from "../_generated/dataModel";

/** A photo's fields as a row holds them. */
export type PhotoFields = WithoutSystemFields<Doc<"photos">>;

/** A photo in someone's vault, whose original Lar keeps. */
export type VaultPhoto = Extract<Doc<"photos">, { readonly source: { readonly kind: "upload" } }>;

/** A photo of a library, whose file Lar only reads. */
export type LibraryPhoto = Extract<Doc<"photos">, { readonly source: { readonly kind: "file" } }>;

/** The shelves that hold photos; `purging` is where a photo is while it is deleted. */
export type CountedShelf = Exclude<PhotoFields["shelf"], "purging">;

/** The shelves a person browses, between which photos of a vault move. */
type BrowsedShelf = Exclude<CountedShelf, "missing" | "clip">;

// SAFETY: a type predicate, not checked by the compiler. Every variant of a photo names one kind of
// source, so a photo whose source is an upload is one of the variants whose source is an upload.
/** Whether a photo is in a vault, not a library. */
export const isVaultPhoto = <Photo extends Pick<PhotoFields, "source">>(
  photo: Photo,
): photo is Extract<Photo, { readonly source: { readonly kind: "upload" } }> =>
  photo.source.kind === "upload";

/**
 * Whether a photo is where favorites and albums show it: on the timeline or in the archive, and not
 * in the trash, being deleted, without its file, or the clip of another.
 */
export const onShow = ({ shelf }: Pick<PhotoFields, "shelf">): boolean =>
  shelf === "timeline" || shelf === "archive";

/** Whether a photo can be made a favorite or put in an album: read by the server, and `onShow`. */
export const keepable = (photo: Doc<"photos">): boolean => photo.state === "ready" && onShow(photo);

/** A photo's fields without the two Convex adds. */
export const fieldsOf = (photo: Doc<"photos">): PhotoFields => {
  const { _id, _creationTime, ...fields } = photo;

  return fields;
};

/** When a photo's file was last changed where it came from, in whole milliseconds. */
export const modifiedAt = (photo: Doc<"photos">): number => {
  const at =
    photo.source.kind === "file"
      ? photo.source.mtimeMs
      : photo.takenFrom === "modified"
        ? photo.takenAt
        : photo._creationTime;

  return Math.max(0, Math.trunc(at));
};

/**
 * What a photo says while nothing is known of what its file holds, as it was not read yet or cannot
 * be: a date, from when the file was last changed, and nothing to show.
 */
export const nothingRead = (modified: number) => ({
  takenAt: modified,
  takenOffset: null,
  takenFrom: "modified" as const,
  width: null,
  height: null,
  durationMs: null,
  blur: null,
  version: null,
  batch: null,
  tries: 0,
  denied: false,
  stale: false,
  play: null,
  camera: null,
  position: null,
  liveId: null,
});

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
  batch: photo.batch,
  tries: photo.tries,
  denied: photo.denied,
  stale: photo.stale,
  play: photo.play,
  camera: photo.camera,
  position: photo.position,
  liveId: photo.liveId,
  clip: photo.clip,
});

const inVault = (photo: VaultPhoto) => ({
  ...readOf(photo),
  place: photo.place,
  source: photo.source,
});

/**
 * A photo as it is while what points at it is deleted: on no shelf a read lists or counts, waiting
 * for no job, and without a clip.
 */
export const purged = (photo: Doc<"photos">): PhotoFields => {
  const facts = { ...readOf(photo), batch: null, play: null, clip: null };

  return isVaultPhoto(photo)
    ? { ...facts, place: photo.place, source: photo.source, shelf: "purging" }
    : { ...facts, place: photo.place, source: photo.source, shelf: "purging" };
};

/**
 * What a change of shelf makes of a photo in a vault: the fields it moves to, `same` when it is
 * there already or not where the change takes photos from, or why it cannot go there from where it
 * is.
 */
export type Change =
  | { readonly kind: "to"; readonly shelf: BrowsedShelf; readonly fields: PhotoFields }
  | { readonly kind: "same" }
  | { readonly kind: "refused"; readonly because: string };

const SAME: Change = { kind: "same" };

const to = (fields: PhotoFields & { readonly shelf: BrowsedShelf }): Change => ({
  kind: "to",
  shelf: fields.shelf,
  fields,
});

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

/**
 * Into the trash, remembering whether it was archived.
 *
 * @param from - The one shelf it may come from; undefined for either.
 */
export const trashed = (
  photo: VaultPhoto,
  now: number,
  from: "timeline" | "archive" | undefined,
): Change => {
  if (from !== undefined && photo.shelf !== from) return SAME;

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

/** A video as the clip of the photo that names it, which says for both where they are. */
export const asClip = (video: Doc<"photos">): PhotoFields =>
  isVaultPhoto(video)
    ? { ...inVault(video), shelf: "clip" }
    : { ...readOf(video), place: video.place, source: video.source, shelf: "clip" };

/**
 * A clip as an ordinary video again. In a vault it is where `photo` is, which named it, as what a
 * person did with the photo they did with both; without one, it is on the timeline.
 */
export const asVideo = (clip: Doc<"photos">, photo: Doc<"photos"> | null): PhotoFields => {
  if (!isVaultPhoto(clip)) {
    return { ...readOf(clip), place: clip.place, source: clip.source, shelf: "timeline" };
  }

  if (photo?.shelf === "archive") {
    return { ...inVault(clip), shelf: "archive", archivedAt: photo.archivedAt };
  }

  return photo?.shelf === "trash"
    ? {
        ...inVault(clip),
        shelf: "trash",
        trashedAt: photo.trashedAt,
        archivedAt: photo.archivedAt,
      }
    : { ...inVault(clip), shelf: "timeline" };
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
