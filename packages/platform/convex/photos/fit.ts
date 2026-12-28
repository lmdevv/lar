import { getDocumentSize } from "convex/values";

import { cut } from "../movies/bounds";
import type { PhotoFields } from "./life";
import type { photosTables } from "./schema";

/** The longest texts a photo keeps, in UTF-16 code units; a longer one is cut. */
const PHOTO_BOUNDS = {
  /** A file's name, as long as Linux lets one be. */
  name: 255,
  /** A camera's maker, model, or lens. */
  camera: 128,
  /** A thumbhash in base64; one over it is no thumbhash, and is dropped. */
  blur: 64,
  /** What joins a Live Photo; an iPhone writes 36 characters. One over it is dropped, as a cut one
   * could be the same as another's. */
  liveId: 200,
} as const;

/**
 * The most bytes, as Convex measures a document, a row of each photos table takes, so reads may
 * reserve that for it (ADR 0005). A library's photo holds a path of up to 4,096 bytes and every
 * text at its maximum in 3-byte characters.
 */
export const TABLE_BYTES = {
  photoVaults: 1024,
  photos: 8 * 1024,
  photoMonths: 1024,
  photoFavorites: 1024,
  photoUploads: 2 * 1024,
  photoAlbums: 1024,
  photoAlbumDetails: 1024,
  photoAlbumItems: 1024,
  photoGarbage: 1024,
  photoTrash: 1024,
  photoDisk: 1024,
} as const satisfies { readonly [Table in keyof typeof photosTables]: number };

/** The first moment a photo can have been taken, as `takenAt` writes it. */
export const TAKEN_MIN = Date.UTC(1900, 0, 1);

const DAY_MS = 24 * 60 * 60 * 1000;

const LAST_MONTH = 12;

/** The most months one place can hold photos of at `now`: 1900 to tomorrow. */
export const monthsUntil = (now: number): number => {
  const last = new Date(now + DAY_MS);

  return (last.getUTCFullYear() - 1900) * LAST_MONTH + last.getUTCMonth() + 1;
};

/**
 * `takenAt` as a whole millisecond between 1900 and tomorrow. A camera with a dead clock writes
 * dates far outside it, and each date outside would be another month to count and to list.
 *
 * @throws Error when it is not a number, a defect in what read the file.
 */
const takenWithin = (takenAt: number, now: number): number => {
  if (Number.isNaN(takenAt)) throw new Error("A photo's date must be a number");

  // Half a millisecond before 1970 truncates to -0, which Convex orders before 0 and a cursor
  // cannot spell. Adding 0 makes it 0.
  return Math.trunc(Math.min(Math.max(takenAt, TAKEN_MIN), now + DAY_MS)) + 0;
};

const label = (text: string | null): string | null =>
  text === null ? null : cut(text, PHOTO_BOUNDS.camera);

/** A text no longer than `most`, or null. */
const within = (text: string | null, most: number): string | null =>
  text !== null && text.length > most ? null : text;

/**
 * A photo's fields within their bounds.
 *
 * @throws Error when its size is not a whole number of bytes, or the document is over its bound,
 * as only a path or an id over its own limit makes it.
 */
export const fitPhoto = (fields: PhotoFields, now: number): PhotoFields => {
  if (!Number.isSafeInteger(fields.bytes) || fields.bytes < 0) {
    throw new Error(`A photo's size is whole bytes; got ${fields.bytes}`);
  }

  const fitted: PhotoFields = {
    ...fields,
    takenAt: takenWithin(fields.takenAt, now),
    name: cut(fields.name, PHOTO_BOUNDS.name),
    blur: within(fields.blur, PHOTO_BOUNDS.blur),
    liveId: within(fields.liveId, PHOTO_BOUNDS.liveId),
    camera:
      fields.camera === null
        ? null
        : {
            ...fields.camera,
            make: label(fields.camera.make),
            model: label(fields.camera.model),
            lens: label(fields.camera.lens),
          },
  };

  const size = getDocumentSize(fitted);

  if (size > TABLE_BYTES.photos) {
    throw new Error(`A photo takes at most ${TABLE_BYTES.photos} bytes; got ${size}`);
  }

  return fitted;
};
