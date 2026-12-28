import { photoKindOf } from "@lar-media/contracts/photos";

import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { enqueue } from "../core/jobs/queue";
import type { PayloadOf } from "../core/jobs/kinds";
import type { JobCtx } from "../core/jobs/store";
import { inOrder } from "../core/lib/inOrder";
import { keptBy } from "../core/scans";
import { fieldsOf, isVaultPhoto, modifiedAt, nothingRead } from "./life";
import type { PhotoFields } from "./life";
import { movePhotos } from "./write";
import type { Moved, NewPhoto, PhotoMove } from "./write";

/** The most photos one `photos.ingest` job reads (ADR 0032). */
const READ_TOGETHER = 32;

const MS_DIGITS = 13;

const ID_CHARS = 12;

/** Sorts after every batch queued before `now`, and before those queued from then on. */
export const batchesFrom = (now: number): string => String(now).padStart(MS_DIGITS, "0");

const newBatch = (now: number): string =>
  `${batchesFrom(now)}-${crypto.randomUUID().replaceAll("-", "").slice(0, ID_CHARS)}`;

/** The library that holds a photo, as its jobs name it; null for a vault's. */
export const libraryOf = (photo: PhotoFields | NewPhoto): Id<"libraries"> | null =>
  isVaultPhoto(photo) ? null : photo.place;

/**
 * Whether the library of a job still holds a photo, in one of the folders it has now. A purge is to
 * delete one it does not, and `movePhotos` refuses to write it, so a job leaves it alone. A vault
 * holds its photos until each is deleted.
 */
export const holdsFor = async (
  db: DatabaseReader,
  libraryId: Id<"libraries"> | null,
): Promise<(photo: Doc<"photos">) => boolean> => {
  if (libraryId === null) return () => true;

  const keeps = await keptBy(db, libraryId);

  return ({ source }) => source.kind === "file" && keeps(source.path);
};

/** A photo to be read, as it is stored until then. */
export type ToRead =
  | { readonly before: null; readonly after: NewPhoto }
  | { readonly before: Doc<"photos">; readonly after: PhotoFields };

const inBatch = ({ before, after }: ToRead, batch: string): PhotoMove =>
  before === null ? { before, after: { ...after, batch } } : { before, after: { ...after, batch } };

/** How long a photo waits after each failed try but the last, while others are read. */
const RETRY_AFTER_MS = [10 * 60 * 1000, 60 * 60 * 1000] as const;

/** Tries in a row after which a photo, or the copy of a video, counts as failed. */
export const TRIES_MAX = RETRY_AFTER_MS.length + 1;

/** How long what failed `tries` times in a row waits for its next try. */
export const retryAfter = (tries: number): number => RETRY_AFTER_MS[tries - 1] ?? 0;

const chunks = <Item>(
  items: ReadonlyArray<Item>,
  size: number,
): ReadonlyArray<ReadonlyArray<Item>> =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, n) =>
    items.slice(n * size, (n + 1) * size),
  );

/** What `readPhotos` does besides, and how. */
interface Reading {
  /** The most photos one job reads. */
  readonly together?: number;
  /** Moves of other photos of the place to make in the same call of `movePhotos`. */
  readonly also?: ReadonlyArray<PhotoMove>;
}

/**
 * Moves photos of one place through `movePhotos` and queues the `photos.ingest` jobs that read
 * them, each for up to 32, in the same mutation, so a photo never waits for a job nobody queued. A
 * photo that another job was to read is left to the new one. One that failed before gets a job of
 * its own, which waits, so it holds up no other.
 *
 * @throws GoneError when a vault or library does not hold one of the photos, and none is moved.
 */
export const readPhotos = async (
  ctx: JobCtx,
  photos: ReadonlyArray<ToRead>,
  { together = READ_TOGETHER, also = [] }: Reading = {},
): Promise<Moved> => {
  const now = Date.now();

  const untried = photos.filter(({ after }) => after.tries === 0);

  const jobs = [
    ...chunks(untried, together).map((read) => ({ batch: newBatch(now), read, waitMs: 0 })),
    ...photos.flatMap((photo) =>
      photo.after.tries === 0
        ? []
        : [{ batch: newBatch(now), read: [photo], waitMs: retryAfter(photo.after.tries) }],
    ),
  ];

  const moved = await movePhotos(ctx, [
    ...jobs.flatMap(({ batch, read }) => read.map((photo) => inBatch(photo, batch))),
    ...also,
  ]);

  const inserted = moved.inserted.values();

  await inOrder(jobs, ({ batch, read, waitMs }) =>
    enqueue(
      ctx,
      {
        kind: "photos.ingest",
        batch,
        photoIds: read.flatMap(({ before }) => before?._id ?? inserted.next().value ?? []),
        libraryId: read[0] === undefined ? null : libraryOf(read[0].after),
      },
      waitMs,
    ),
  );

  return moved;
};

/** A photo whose file cannot be read. It keeps nothing of a file that was there before. */
const unreadable = (photo: Doc<"photos">): PhotoFields => ({
  ...fieldsOf(photo),
  ...nothingRead(modifiedAt(photo)),
  kind: photoKindOf(photo.name) ?? photo.kind,
  state: "failed",
});

/**
 * A photo whose file the server has no permission to read. It stays as it was shown while the file is
 * still the one that was read, so a slip in the permissions of a disk costs no library its pictures.
 */
export const closed = (photo: Doc<"photos">): PhotoFields =>
  photo.version === null || photo.stale
    ? { ...unreadable(photo), denied: true }
    : {
        ...fieldsOf(photo),
        state: "ready",
        batch: null,
        tries: 0,
        denied: true,
        play: photo.kind === "video" ? (photo.play ?? "failed") : null,
      };

/** Counts a failed try of a photo: queues it to be tried again later, or marks it failed at last. */
export const tryAgain = (ctx: JobCtx, photo: Doc<"photos">): Promise<Moved> => {
  const tries = photo.tries + 1;

  return tries < TRIES_MAX
    ? readPhotos(ctx, [{ before: photo, after: { ...fieldsOf(photo), tries } }])
    : movePhotos(ctx, [{ before: photo, after: unreadable(photo) }]);
};

/** The job that makes the copy of a video for `version`. */
export const copyJob = (
  photo: Pick<Doc<"photos">, "_id"> & PhotoFields,
  version: string,
): PayloadOf<"photos.video"> => ({
  kind: "photos.video",
  photoId: photo._id,
  version,
  libraryId: libraryOf(photo),
});

/** Queues the copy of a video that has none yet, after the wait its failed tries ask for. */
export const copyVideo = async (
  ctx: JobCtx,
  photo: Pick<Doc<"photos">, "_id"> & PhotoFields,
): Promise<void> => {
  if (photo.version === null || photo.play !== "processing") return;

  await enqueue(ctx, copyJob(photo, photo.version), retryAfter(photo.tries));
};
