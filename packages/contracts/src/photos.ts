/**
 * What the core and the media server must agree on about photos (ADR 0032): which files are photos,
 * and where the server keeps each photo's files inside `PHOTOS_DIR`.
 */

/** Extensions of the pictures and videos a photo library shows, by kind. */
const EXTENSIONS = {
  image: [
    ["jpg", "jpeg", "jpe", "png", "webp", "gif", "avif", "tif", "tiff", "heic", "heif", "hif"],
    ["dng", "cr2", "cr3", "nef", "nrw", "arw", "raf", "orf", "rw2"],
  ].flat(),
  video: ["mp4", "mov", "m4v", "3gp", "3g2", "webm", "mkv"],
} as const;

/** Whether a photo is a still or a video. */
export type PhotoKind = keyof typeof EXTENSIONS;

const KINDS: ReadonlyMap<string, PhotoKind> = new Map([
  ...EXTENSIONS.image.map((extension) => [extension, "image"] as const),
  ...EXTENSIONS.video.map((extension) => [extension, "video"] as const),
]);

/** Every extension of the files Lar shows, in lower case, without the dot. */
export const PHOTO_EXTENSIONS: ReadonlyArray<string> = [...KINDS.keys()];

/** What follows the last dot of a file's name, in lower case; null for a name without one. */
const extensionOf = (name: string): string | null =>
  /[^./]\.(?<extension>[^./]+)$/u.exec(name)?.groups?.["extension"]?.toLowerCase() ?? null;

/** What a file is by its name or path, or null when Lar shows no such file. */
export const photoKindOf = (name: string): PhotoKind | null =>
  KINDS.get(extensionOf(name) ?? "") ?? null;

const ATTEMPT_DIGITS = 4;

/**
 * Names what one attempt of an ingest job makes of a photo: its folder on disk, and part of its
 * pictures' addresses. `batch` starts with the time the job was queued, so a later attempt's
 * version sorts after an earlier one's.
 */
export const photoVersion = (batch: string, attempt: number): string =>
  `${batch}-${String(attempt).padStart(ATTEMPT_DIGITS, "0")}`;

/** The folder of everything made from a photo, inside `PHOTOS_DIR`. */
export const derivedFolder = (photoId: string): string => `derived/${photoId}`;

/** The folder of what one version of a photo is shown with, inside `PHOTOS_DIR`. */
export const versionFolder = (photoId: string, version: string): string =>
  `${derivedFolder(photoId)}/${version}`;

/** The files of a version's folder: two JPEGs, and a video's copy that browsers play. */
export const DERIVED_FILES = {
  preview: "preview.jpg",
  thumb: "thumb.jpg",
  play: "play.mp4",
} as const;

/**
 * Where a vault keeps the file someone uploaded, inside `PHOTOS_DIR`. The name they gave it stays
 * in the core: only its extension is on disk, and only one Lar knows.
 */
export const originalPath = (upload: {
  readonly vaultId: string;
  readonly uploadId: string;
  readonly name: string;
}): string => {
  const extension = extensionOf(upload.name);

  return `originals/${upload.vaultId}/${upload.uploadId}.${extension !== null && KINDS.has(extension) ? extension : "bin"}`;
};

/** Where the bytes of an upload wait until all of them are there, inside `PHOTOS_DIR`. */
export const partPath = (uploadId: string): string => `incoming/${uploadId}.part`;

/**
 * The file at the top of `PHOTOS_DIR` that marks the folder as the server's own. No dot starts its
 * name, so that a copy of everything in the folder has it.
 */
export const DISK_MARK = "lar-photos-id";

/**
 * How long a file stays on the disk after nothing names it. An answer still being sent can end, and
 * an original put in its place after its upload was forgotten is deleted all the same.
 */
export const UNUSED_KEPT_MS = 10 * 60 * 1000;

const UPLOADED = /^(?:originals\/[^/]+|(?<incoming>incoming))\/(?<uploadId>[^/.]+)\.[^/]+$/u;

/** Which upload's file a path of `originalPath` or `partPath` is; null for any other path. */
export const uploadedFile = (
  path: string,
): { readonly kind: "original" | "part"; readonly uploadId: string } | null => {
  const groups = UPLOADED.exec(path)?.groups;
  const uploadId = groups?.["uploadId"];

  return uploadId === undefined
    ? null
    : { kind: groups?.["incoming"] === undefined ? "original" : "part", uploadId };
};
