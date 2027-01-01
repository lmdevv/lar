/**
 * Which photo the viewer's buttons are for, and which of its files go with it. Every action on the
 * open photo takes both from here, as the pages and the server's answers come and go at their own
 * time.
 */
import { openFiles } from "@lar-media/photos-core/details";
import type { OpenFiles, PhotoDetail } from "@lar-media/photos-core/details";

import type { Parcel, Purpose } from "@/outgoing/sending";

/** A photo, and what the server tells of it. */
export interface Known {
  readonly photo: string;
  /** Null until the server has told. */
  readonly detail: PhotoDetail | null;
  readonly files: OpenFiles | null;
}

/** The photo the actions are for. */
export interface Target extends Known {
  /** What leaves the app with it; null while that is not known, or when the person may not have it. */
  readonly parcel: Parcel | null;
  readonly isGone: boolean;
  /** Whether there is a file to send, as far as is known. */
  readonly maySend: boolean;
}

/** What is known of a photo by the last answer of the server, which may be of another one. */
export const knownOf = (photo: string, last: PhotoDetail | null): Known => {
  const detail = last?.id === photo ? last : null;

  return { photo, detail, files: detail === null ? null : openFiles(detail, null) };
};

const parcelOf = ({ detail, files }: Known): Parcel | null => {
  if (detail?.seenIn !== "place" || !files?.original) return null;

  const { clip } = detail;

  return {
    photo: { file: files.original, name: detail.name, bytes: detail.bytes },
    clip:
      clip === null || files.clipOriginal === null
        ? null
        : { file: files.clipOriginal, name: clip.name, bytes: clip.bytes },
    isVideo: detail.kind === "video",
  };
};

/**
 * What the actions are for now: the photo in the middle of the screen, be it on its way there.
 *
 * @param photo - The photo in the middle.
 * @param rested - The photo the pages last rested on, which may be another one meanwhile.
 * @param gone - The photo that is gone; null for none.
 */
export const targetOf = (photo: string, rested: Known, gone: string | null): Target => {
  const known = rested.photo === photo ? rested : knownOf(photo, null);
  const parcel = parcelOf(known);
  const isGone = gone === photo;

  return {
    ...known,
    parcel,
    isGone,
    maySend: !isGone && (known.detail === null || parcel !== null),
  };
};

/** A press on Share or Save, and the photo it was for. */
export interface Asked {
  readonly photo: string;
  readonly purpose: Purpose;
}

/**
 * What goes out for a press: a parcel, or nothing yet while the server has not said which files the
 * photo has, or never, as the person has gone on or there is nothing to send.
 *
 * @param target - What the actions are for now; null once the viewer closes.
 */
export const answerTo = ({ photo }: Asked, target: Target | null): Parcel | "later" | "never" => {
  if (target === null || target.photo !== photo || !target.maySend) return "never";

  return target.parcel ?? "later";
};
