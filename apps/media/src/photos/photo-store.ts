/**
 * `PHOTOS_DIR`: what the server makes of each photo, in a folder for each version of it, and the
 * originals of people's vaults. Everything here is reached by a name the core made, never one a
 * person gave.
 */
import { basename, dirname, join } from "node:path";

import {
  DERIVED_FILES,
  derivedFolder,
  originalPath,
  versionFolder,
} from "@lar-media/contracts/photos";
import type { Lease } from "@lar-media/contracts/server-functions";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  type PlatformError,
  Predicate,
  Schema,
  type Scope,
} from "effect";

import * as MediaConfig from "../media-config.ts";
import { freeBytes } from "../platform/node-directories.ts";

/**
 * A folder of a photo, or of one version of it, inside `PHOTOS_DIR`. The IDs of the core are
 * lowercase letters and digits, and a version is those and dashes (`photoVersion`).
 */
const DERIVED = /^derived\/[0-9a-z]{1,64}(?:\/[0-9a-z][0-9a-z-]{0,63})?$/u;

/** The folder of every photo's folder, inside `PHOTOS_DIR`. */
const DERIVED_DIR = "derived";

/**
 * Free space the photo jobs leave on the disk, 2 GiB: by default it holds the core's database too,
 * which stops when it is full.
 */
const FREE_MIN = 2 * 1024 * 1024 * 1024;

/** `PHOTOS_DIR` could not be read or written. */
class PhotoStoreFailed extends Schema.TaggedError<
  PhotoStoreFailed,
  { readonly brand: unique symbol }
>()("PhotoStoreFailed", { cause: Schema.Defect() }) {
  override get message(): string {
    return "The photos folder could not be read or written";
  }
}

/**
 * A path is not a photo's folder inside `PHOTOS_DIR`: it has another form, a link stands on the way
 * to it, or no folder is there.
 */
class NotAPhotoFolder extends Schema.TaggedError<
  NotAPhotoFolder,
  { readonly brand: unique symbol }
>()("NotAPhotoFolder", {}) {
  override get message(): string {
    return "Refused a path that is not a photo's folder";
  }
}

/** Why a photo's files could not be written or deleted. */
export type StoreError = NotAPhotoFolder | PhotoStoreFailed;

/** The copy of a video while it is made, in a file that is deleted unless it is kept. */
export interface UnfinishedCopy {
  readonly path: string;
  /** Puts it in place as the version's `play.mp4`. */
  readonly keep: Effect.Effect<void, StoreError>;
}

/**
 * The files of the photos domain. Everything the server writes or deletes here goes through one
 * check of where its folder really is (`realFolder`), so a link never leads it to other files.
 *
 * A version's folder without both of its pictures is a reading that did not end. The server deletes
 * those it stops itself, so one that is there when a job begins again is where the server died.
 */
export interface Interface {
  /** The absolute folder of one version of a photo, for reading. */
  readonly folderOf: (photoId: string, version: string) => string;
  /** The absolute path of a vault's original. */
  readonly originalOf: (upload: Parameters<typeof originalPath>[0]) => string;
  /** Makes the folder of a photo's version, unless it is there, and answers where it is. */
  readonly begin: (photoId: string, version: string) => Effect.Effect<string, StoreError>;
  /** Whether the server died reading a photo in an earlier attempt of the job `version` is of. */
  readonly died: (photoId: string, version: string) => Effect.Effect<boolean, StoreError>;
  /** Deletes the folder of a version without both of its pictures. */
  readonly dropUnfinished: (photoId: string, version: string) => Effect.Effect<void, StoreError>;
  /** Deletes the folders of a photo's versions before `version`, but those of `named`. */
  readonly dropEarlier: (
    photoId: string,
    version: string,
    named: ReadonlyArray<string>,
  ) => Effect.Effect<void, StoreError>;
  /**
   * Deletes a photo's folder, or one version's, given as the core names it, relative to
   * `PHOTOS_DIR`. One that is not there is deleted already.
   */
  readonly remove: (path: string) => Effect.Effect<void, StoreError>;
  /** Deletes the unfinished copies of a version's video, and answers whether any were there. */
  readonly dropCopies: (photoId: string, version: string) => Effect.Effect<boolean, StoreError>;
  /** An empty file in a version's folder for its video's copy, named by the job's attempt. */
  readonly newCopy: (
    photoId: string,
    version: string,
    attempt: Lease,
  ) => Effect.Effect<UnfinishedCopy, StoreError, Scope.Scope>;
  /** Whether the folder can be written, with `bytes` to spare beyond what the jobs leave free. */
  readonly hasRoom: (bytes?: number) => Effect.Effect<boolean>;
}

/** The files of the photos domain. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PhotoStore",
) {}

/** The unfinished copies in a version's folder start with this. */
const UNFINISHED = ".play-";

/** What the versions of one job's attempts share (`photoVersion`). */
const jobOf = (version: string): string => version.slice(0, version.lastIndexOf("-"));

const storeFailed = (cause: PlatformError.PlatformError) => new PhotoStoreFailed({ cause });

/** A folder that something else, such as a link to nowhere, stands in place of is only that photo's. */
const notMade = (cause: PlatformError.PlatformError): StoreError =>
  Predicate.isTagged(cause.reason, "AlreadyExists") ? new NotAPhotoFolder() : storeFailed(cause);

const make = Effect.gen(function* () {
  const { photosDir } = yield* MediaConfig.Service;
  const fs = yield* FileSystem.FileSystem;

  /** Where a folder of `PHOTOS_DIR` really is, or null when it is not there. */
  const realFolder = Effect.fnUntraced(function* (
    path: string,
  ): Effect.fn.Return<string | null, StoreError> {
    const folder = join(photosDir, path);

    if (!(yield* fs.exists(folder).pipe(Effect.mapError(storeFailed)))) return null;

    const [root, real] = yield* Effect.all([fs.realPath(photosDir), fs.realPath(folder)]).pipe(
      Effect.mapError(storeFailed),
    );

    return real === join(root, path) ? real : yield* new NotAPhotoFolder();
  });

  const remove = Effect.fn("PhotoStore.remove")(function* (path: string) {
    if (!DERIVED.test(path)) return yield* new NotAPhotoFolder();

    // The last part may be a link, which is deleted itself; none before it may be.
    const parent = yield* realFolder(dirname(path));

    if (parent === null) return undefined;

    return yield* fs
      .remove(join(parent, basename(path)), { recursive: true, force: true })
      .pipe(Effect.mapError(storeFailed));
  });

  const begin = Effect.fn("PhotoStore.begin")(function* (photoId: string, version: string) {
    const path = versionFolder(photoId, version);

    if (!DERIVED.test(path)) return yield* new NotAPhotoFolder();

    // Each folder on the way is checked before the next is made in it.
    for (const part of [derivedFolder(photoId), path]) {
      const parent = yield* realFolder(dirname(part));

      if (parent === null) return yield* new NotAPhotoFolder();

      yield* fs
        .makeDirectory(join(parent, basename(part)), { recursive: true })
        .pipe(Effect.mapError(notMade));
    }

    return (yield* realFolder(path)) ?? (yield* new NotAPhotoFolder());
  });

  const isWhole = (folder: string) =>
    Effect.forEach([DERIVED_FILES.preview, DERIVED_FILES.thumb], (file) =>
      fs.exists(join(folder, file)),
    ).pipe(
      Effect.map((found) => found.every(Boolean)),
      Effect.mapError(storeFailed),
    );

  /** The versions before `version` that a photo has a folder of. */
  const earlier = Effect.fnUntraced(function* (photoId: string, version: string) {
    const folder = yield* realFolder(derivedFolder(photoId));

    if (folder === null) return [];

    const names = yield* fs.readDirectory(folder).pipe(Effect.mapError(storeFailed));

    return names.filter((name) => name < version);
  });

  const died = Effect.fn("PhotoStore.died")(function* (photoId: string, version: string) {
    const sameJob = (yield* earlier(photoId, version)).filter(
      (name) => jobOf(name) === jobOf(version),
    );

    const whole = yield* Effect.forEach(sameJob, (name) =>
      isWhole(join(photosDir, versionFolder(photoId, name))),
    );

    return !whole.every(Boolean);
  });

  const dropUnfinished = Effect.fn("PhotoStore.dropUnfinished")(function* (
    photoId: string,
    version: string,
  ) {
    const path = versionFolder(photoId, version);
    const folder = yield* realFolder(path);

    if (folder !== null && !(yield* isWhole(folder))) yield* remove(path);
  });

  const dropEarlier = Effect.fn("PhotoStore.dropEarlier")(function* (
    photoId: string,
    version: string,
    named: ReadonlyArray<string>,
  ) {
    yield* Effect.forEach(
      (yield* earlier(photoId, version)).filter((name) => !named.includes(name)),
      (name) => remove(versionFolder(photoId, name)),
      { discard: true },
    );
  });

  const dropCopies = Effect.fn("PhotoStore.dropCopies")(function* (
    photoId: string,
    version: string,
  ) {
    const folder = yield* realFolder(versionFolder(photoId, version));

    if (folder === null) return yield* new NotAPhotoFolder();

    const names = yield* fs.readDirectory(folder).pipe(Effect.mapError(storeFailed));
    const unfinished = names.filter((name) => name.startsWith(UNFINISHED));

    yield* Effect.forEach(
      unfinished,
      (name) => fs.remove(join(folder, name), { force: true }).pipe(Effect.mapError(storeFailed)),
      { discard: true },
    );

    return unfinished.length > 0;
  });

  const newCopy = Effect.fn("PhotoStore.newCopy")(function* (
    photoId: string,
    version: string,
    { jobId, attempt }: Lease,
  ) {
    const versionPath = versionFolder(photoId, version);
    const name = `${UNFINISHED}${String(attempt)}-${jobId}.mp4`;

    const inFolder = realFolder(versionPath).pipe(
      Effect.filterOrFail(Predicate.isNotNull, () => new NotAPhotoFolder()),
    );

    const path = yield* Effect.acquireRelease(
      inFolder.pipe(
        Effect.map((folder) => join(folder, name)),
        Effect.tap((file) =>
          fs.writeFile(file, new Uint8Array(), { flag: "wx" }).pipe(Effect.mapError(storeFailed)),
        ),
      ),
      () =>
        inFolder.pipe(
          Effect.flatMap((folder) => fs.remove(join(folder, name), { force: true })),
          Effect.ignore,
        ),
    );

    return {
      path,
      keep: inFolder.pipe(
        Effect.flatMap((folder) =>
          fs
            .rename(join(folder, name), join(folder, DERIVED_FILES.play))
            .pipe(Effect.mapError(storeFailed)),
        ),
      ),
    } satisfies UnfinishedCopy;
  });

  const hasRoom = (bytes = 0) =>
    fs.makeDirectory(join(photosDir, DERIVED_DIR), { recursive: true }).pipe(
      Effect.andThen(realFolder(DERIVED_DIR)),
      Effect.andThen(fs.access(join(photosDir, DERIVED_DIR), { writable: true })),
      Effect.andThen(
        Effect.tryPromise({
          try: () => freeBytes(photosDir),
          catch: (cause) => new PhotoStoreFailed({ cause }),
        }),
      ),
      Effect.map((free) => free >= FREE_MIN + bytes),
      Effect.catchCause((cause) =>
        Effect.logWarning("PhotoStore.unavailable", cause).pipe(Effect.as(false)),
      ),
    );

  return Service.of({
    folderOf: (photoId, version) => join(photosDir, versionFolder(photoId, version)),
    originalOf: (upload) => join(photosDir, originalPath(upload)),
    begin,
    died,
    dropUnfinished,
    dropEarlier,
    remove,
    dropCopies,
    newCopy,
    hasRoom,
  });
});

/** The photos folder of `PHOTOS_DIR`. */
export const layer: Layer.Layer<Service, never, MediaConfig.Service | FileSystem.FileSystem> =
  Layer.effect(Service, make);
