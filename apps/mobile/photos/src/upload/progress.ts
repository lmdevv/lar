import { whyOf } from "@lar-media/photos-core/upload-trouble";
import type { UploadReason } from "@lar-media/photos-core/upload-trouble";
import { announcementOf, notUploadedOf, outcomeOf } from "@lar-media/photos-core/upload-words";
import type { UploadCounts } from "@lar-media/photos-core/upload-words";

/** A photo on its way. */
export interface PhotoLeft {
  readonly id: string;
  readonly name: string;
  /** The part of it that the server has, from 0 to 1; absent while it waits. */
  readonly share?: number;
}

/** A photo that was not uploaded. */
export interface PhotoFailed extends PhotoLeft {
  readonly reason: UploadReason;
  /** The server's own sentence, where it gave one. */
  readonly message?: string;
}

/** How the sender says the uploads go (`Progress.swift`). A Live Photo counts once. */
export interface PhoneProgress {
  readonly total: number;
  readonly uploaded: number;
  readonly had: number;
  readonly restored: number;
  readonly failed: number;
  /** How many of those that failed may go through when they are tried again. */
  readonly again: number;
  /** How many can still get there, by themselves or when they are tried again. */
  readonly waiting: number;
  readonly share: number;
  readonly going: boolean;
  readonly away: boolean;
  /** The first of those on their way. */
  readonly left: ReadonlyArray<PhotoLeft>;
  /** The first of those that failed. */
  readonly failures: ReadonlyArray<PhotoFailed>;
}

/** How the uploads go, as the sender tells it (`Told` in `Progress.swift`). */
export interface ToldProgress {
  /** The session that was there then, by its ID; absent while nobody was signed in. */
  readonly session?: string;
  /** Goes up each time. What is told may arrive in another order. */
  readonly nth: number;
  readonly progress: PhoneProgress;
}

/** The numbers as the words for uploads take them. Nothing is looked for or left out here. */
export const countsOf = (progress: PhoneProgress): UploadCounts => ({
  ...progress,
  stopped: null,
  leftOut: { count: 0 },
  looking: false,
});

/**
 * What the sign says beside its check once all went. It says nothing of photos that were only
 * uploaded: they show in the timeline. Those that were there already show nowhere else. The bar has
 * room for one count, and the list has them all.
 */
export const endingOf = (progress: PhoneProgress): string | null => {
  const { had, restored } = progress;

  if (had + restored === 0) return null;

  return outcomeOf({
    ...countsOf(progress),
    uploaded: 0,
    restored: had > 0 ? 0 : restored,
  });
};

/** What VoiceOver says of its own accord when it changes; empty when there is nothing to say. */
export const spokenOf = (progress: PhoneProgress): string =>
  progress.total === 0 ? "" : announcementOf(countsOf(progress));

/** A share in percent. It is never 100, as the server has not said yet that it has all of it. */
export const percentOf = (share: number): number => Math.min(99, Math.floor(share * 100));

/** What the sign's button is called: what goes on, and how far it is. */
export const signLabelOf = (progress: PhoneProgress): string => {
  const { going, away, share } = progress;

  if (!going) return spokenOf(progress);

  return away ? "Reconnecting" : `Uploading, ${percentOf(share)} percent`;
};

/** What the person loses when the photos are forgotten, null when that is nothing. */
export const lossOf = ({ waiting }: Pick<PhoneProgress, "waiting">): string | null => {
  if (waiting === 0) return null;

  return `${waiting.toLocaleString()} ${waiting === 1 ? "photo" : "photos"} won’t be uploaded.`;
};

/** Photos that were not uploaded for one reason. */
export interface FailedFor {
  readonly why: string;
  readonly photos: ReadonlyArray<PhotoFailed>;
}

/** The photos that failed, by the reason, in the order the reasons came up. */
export const failedFor = (failures: PhoneProgress["failures"]): ReadonlyArray<FailedFor> => {
  const byReason = new Map<string, Array<PhotoFailed>>();

  for (const photo of failures) {
    const why = whyOf(photo.reason, photo.message ?? null);
    const same = byReason.get(why);

    if (same === undefined) byReason.set(why, [photo]);
    else same.push(photo);
  }

  return [...byReason].map(([why, photos]) => ({ why, photos }));
};

/** How many of `count` photos a list leaves out that names `named`; null when it names all. */
export const moreThan = (named: number, count: number): string | null =>
  count > named ? `and ${(count - named).toLocaleString()} more` : null;

/** What became of the photos, as the list's last line. */
export const summaryOf = (progress: PhoneProgress): string => {
  const counts = countsOf(progress);

  return [outcomeOf(counts), notUploadedOf(counts)].filter((each) => each !== "").join(" · ");
};
