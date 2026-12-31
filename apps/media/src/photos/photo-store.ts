/**
 * `PHOTOS_DIR`: what the server makes of each photo, in a folder for each version of it, and the
 * originals of people's vaults. Everything here is reached by a name the core made, never one a
 * person gave.
 */
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";

import {
  DERIVED_FILES,
  DISK_MARK,
  derivedFolder,
  originalPath,
  partPath,
  uploadedFile as fileOfUpload,
  versionFolder,
} from "@lar-media/contracts/photos";
import { Bytes } from "@lar-media/contracts/units";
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
  Stream,
} from "effect";

import * as MediaConfig from "../media-config.ts";
import { isNotFound } from "../platform/file-info.ts";
import { errorCode, freeBytes, removeIfEmpty } from "../platform/node-directories.ts";

/**
 * A folder of a photo, or of one version of it, inside `PHOTOS_DIR`. The IDs of the core are
 * lowercase letters and digits, and a version is those and dashes (`photoVersion`).
 */
const DERIVED = /^derived\/[0-9a-z]{1,64}(?:\/[0-9a-z][0-9a-z-]{0,63})?$/u;

/** An upload's file: a vault's original (`originalPath`), or one that is not whole yet (`partPath`). */
const UPLOADED =
  /^(?:originals\/[0-9a-z]{1,64}\/[0-9a-z]{1,64}\.[0-9a-z]{1,8}|incoming\/[0-9a-z]{1,64}\.part)$/u;

/** The folder of every photo's folder, inside `PHOTOS_DIR`. */
const DERIVED_DIR = "derived";

/** The folder of the vaults' folders of originals, inside `PHOTOS_DIR`. */
const ORIGINALS_DIR = "originals";

/** The folder of the uploads that are not whole yet, inside `PHOTOS_DIR`. */
const INCOMING_DIR = "incoming";

/**
 * Free space the photo jobs and uploads leave on the disk, 2 GiB: by default it holds the core's
 * database too, which stops when it is full.
 */
const FREE_MIN = 2 * 1024 * 1024 * 1024;

/**
 * `PHOTOS_DIR` could not be read or written. `reason` is the code of the failure alone: a log that an
 * admin reads takes this error, and the system's own words name the file, whose folder is a vault.
 */
class PhotoStoreFailed extends Schema.TaggedError<
  PhotoStoreFailed,
  { readonly brand: unique symbol }
>()("PhotoStoreFailed", { reason: Schema.String }) {
  override get message(): string {
    return `The photos folder could not be read or written: ${this.reason}`;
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

/** Uploads wait on another disk, or in another mount, than the originals, where a file cannot become one in one step. */
export class UploadsApart extends Schema.TaggedError<
  UploadsApart,
  { readonly brand: unique symbol }
>()("UploadsApart", {}) {
  override get message(): string {
    return "The server's incoming and originals folders are on different disks or mounts; the photos folder must be one";
  }
}

/** Why a photo's files could not be written or deleted. */
export type StoreError = NotAPhotoFolder | PhotoStoreFailed;

/** An upload by what names its files. */
type Uploaded = Parameters<typeof originalPath>[0];

/** How many bytes of an upload that is not whole are on the disk. */
interface Part {
  readonly uploadId: string;
  readonly bytes: Bytes;
}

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
  readonly originalOf: (upload: Uploaded) => string;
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
  /**
   * Deletes what the core says nothing names any more: a photo's folder, as `remove` does, or an
   * upload's file with the vault's folder it leaves empty. Nothing else deletes an original.
   */
  readonly removeUnused: (path: string) => Effect.Effect<void, StoreError>;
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
  /** The bytes `hasRoom` has to spare, below 0 when there is no room or the folder cannot be written. */
  readonly spare: Effect.Effect<number>;
  /** The mark on the folder, or null for one without. */
  readonly mark: Effect.Effect<string | null, StoreError>;
  /** Marks the folder, in one step that is safely on the disk, and answers the mark. */
  readonly writeMark: (mark: string) => Effect.Effect<string, StoreError>;
  /** What the disk has beyond what is left free, below 0 when it is past that, and the parts on it. */
  readonly roomForUploads: Effect.Effect<
    { readonly free: number; readonly parts: ReadonlyArray<Part> },
    StoreError | UploadsApart
  >;
  /** How many bytes of an upload are safely on the disk. */
  readonly received: (uploadId: string) => Effect.Effect<number, StoreError>;
  /**
   * Adds `bytes` to the end of an upload, and ends once they are safely on the disk, however many
   * came before `bytes` failed or this was interrupted. `wrote` hears how many each time that some
   * are written, before the next are asked for.
   */
  readonly append: <E, R>(
    uploadId: string,
    bytes: Stream.Stream<Uint8Array, E, R>,
    wrote: (count: number) => void,
  ) => Effect.Effect<void, StoreError | E, R>;
  /** The SHA-256 of an upload's bytes, in lower-case hex. */
  readonly hashOfPart: (uploadId: string) => Effect.Effect<string, StoreError>;
  /** Deletes the bytes of an upload that is not an original. */
  readonly dropPart: (uploadId: string) => Effect.Effect<void, StoreError>;
  /**
   * Makes an upload's bytes a vault's original, in one step that is safely on the disk. One that is
   * there with all of its bytes stays as it is.
   */
  readonly place: (
    upload: Uploaded & { readonly bytes: number },
  ) => Effect.Effect<void, StoreError | UploadsApart>;
  /** Whether a vault's original is there with all of its bytes. */
  readonly isPlaced: (
    upload: Uploaded & { readonly bytes: number },
  ) => Effect.Effect<boolean, StoreError>;
  /** The SHA-256 of a vault's original, in lower-case hex. */
  readonly hashOfOriginal: (upload: Uploaded) => Effect.Effect<string, StoreError>;
}

/** The files of the photos domain. */
export class Service extends Context.Service<Service, Interface>()(
  "@lar-media/server/PhotoStore",
) {}

/** A mark of the folder is a UUID on a line. Anything else, such as an empty file, is none. */
const MARK = /^(?<mark>[0-9a-f-]{36})\s*$/u;

/** How much of a file is read at once to hash it. */
const HASH_CHUNK_BYTES = 256 * 1024;

/** The unfinished copies in a version's folder start with this. */
const UNFINISHED = ".play-";

/** What the versions of one job's attempts share (`photoVersion`). */
const jobOf = (version: string): string => version.slice(0, version.lastIndexOf("-"));

const storeFailed = ({ reason }: PlatformError.PlatformError) =>
  new PhotoStoreFailed({ reason: errorCode(reason.cause) });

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

  const free = Effect.tryPromise({
    try: () => freeBytes(photosDir),
    catch: (cause) => new PhotoStoreFailed({ reason: errorCode(cause) }),
  });

  const spare = fs.makeDirectory(join(photosDir, DERIVED_DIR), { recursive: true }).pipe(
    Effect.andThen(realFolder(DERIVED_DIR)),
    Effect.andThen(fs.access(join(photosDir, DERIVED_DIR), { writable: true })),
    Effect.andThen(free),
    Effect.map((left) => left - FREE_MIN),
    Effect.catchCause((cause) =>
      Effect.logWarning("PhotoStore.unavailable", cause).pipe(Effect.as(-1)),
    ),
  );

  const hasRoom = (bytes = 0) => Effect.map(spare, (left) => left >= bytes);

  /** Where a folder of `PHOTOS_DIR` that a photo's folders are not in really is, made if needed. */
  const madeFolder = Effect.fnUntraced(function* (path: string) {
    yield* fs
      .makeDirectory(join(photosDir, path), { recursive: true })
      .pipe(Effect.mapError(notMade));

    return (yield* realFolder(path)) ?? (yield* new NotAPhotoFolder());
  });

  /** Where an upload's file is, in a folder that is there; none for a path of another form. */
  const uploadedFile = Effect.fnUntraced(function* (path: string) {
    if (!UPLOADED.test(path)) return yield* new NotAPhotoFolder();

    const folder = yield* realFolder(dirname(path));

    return folder === null ? null : join(folder, basename(path));
  });

  /** The bytes of a file; 0 for one that is not there. */
  const sizeOf = (file: string) =>
    fs.stat(file).pipe(
      Effect.map(({ size }) => Number(size)),
      Effect.catchIf(isNotFound, () => Effect.succeed(0)),
      Effect.mapError(storeFailed),
    );

  /** Writes what the system still holds of a file, or of a folder's names, to the disk. */
  const settle = (path: string) =>
    Effect.scoped(Effect.flatMap(fs.open(path, { flag: "r" }), (file) => file.sync)).pipe(
      Effect.mapError(storeFailed),
    );

  const received = Effect.fn("PhotoStore.received")(function* (uploadId: string) {
    const file = yield* uploadedFile(partPath(uploadId));
    const size = file === null ? 0 : yield* sizeOf(file);

    // The size is read first: what another request adds meanwhile may not be on the disk yet.
    if (file !== null && size > 0) yield* settle(file);

    return size;
  });

  const roomForUploads = Effect.gen(function* () {
    const incoming = yield* madeFolder(INCOMING_DIR);
    const originals = yield* madeFolder(ORIGINALS_DIR);

    const [from, to] = yield* Effect.all([fs.stat(incoming), fs.stat(originals)]).pipe(
      Effect.mapError(storeFailed),
    );

    if (from.dev !== to.dev) return yield* new UploadsApart();

    const names = yield* fs.readDirectory(incoming).pipe(Effect.mapError(storeFailed));

    const parts = yield* Effect.forEach(names, (name) =>
      Effect.map(sizeOf(join(incoming, name)), (bytes) => ({
        uploadId: fileOfUpload(`${INCOMING_DIR}/${name}`)?.uploadId ?? name,
        bytes: Bytes.make(bytes),
      })),
    );

    return { free: (yield* free) - FREE_MIN, parts };
  }).pipe(Effect.withSpan("PhotoStore.roomForUploads"));

  const append = Effect.fn("PhotoStore.append")(function* <E, R>(
    uploadId: string,
    bytes: Stream.Stream<Uint8Array, E, R>,
    wrote: (count: number) => void,
  ) {
    yield* madeFolder(INCOMING_DIR);

    const path = (yield* uploadedFile(partPath(uploadId))) ?? (yield* new NotAPhotoFolder());

    yield* Effect.scoped(
      Effect.gen(function* () {
        const file = yield* fs
          .open(path, { flag: "a", mode: 0o600 })
          .pipe(Effect.mapError(storeFailed));

        // A write goes on in the system when its fiber is interrupted, and would land after the
        // next request read the size.
        yield* bytes.pipe(
          Stream.runForEach((part) =>
            file
              .writeAll(part)
              .pipe(
                Effect.andThen(Effect.sync(() => wrote(part.length))),
                Effect.uninterruptible,
                Effect.mapError(storeFailed),
              ),
          ),
          Effect.onExit(() => file.sync.pipe(Effect.mapError(storeFailed))),
        );
      }),
    );
  });

  const hashOf = Effect.fn("PhotoStore.hash")(function* (path: string) {
    const file = (yield* uploadedFile(path)) ?? (yield* new NotAPhotoFolder());
    const hash = createHash("sha256");

    yield* fs.stream(file, { chunkSize: HASH_CHUNK_BYTES }).pipe(
      Stream.runForEach((part) => Effect.sync(() => hash.update(part))),
      Effect.mapError(storeFailed),
    );

    return hash.digest("hex");
  });

  const dropFile = Effect.fnUntraced(function* (path: string) {
    const file = yield* uploadedFile(path);

    if (file !== null) yield* fs.remove(file, { force: true }).pipe(Effect.mapError(storeFailed));
  });

  const isPlaced = (upload: Uploaded & { readonly bytes: number }) =>
    uploadedFile(originalPath(upload)).pipe(
      Effect.flatMap((file) => (file === null ? Effect.succeed(0) : sizeOf(file))),
      Effect.map((size) => size === upload.bytes),
    );

  const place = Effect.fn("PhotoStore.place")(function* (
    upload: Uploaded & { readonly bytes: number },
  ) {
    const path = originalPath(upload);

    if (!UPLOADED.test(path)) return yield* new NotAPhotoFolder();

    const originals = yield* madeFolder(ORIGINALS_DIR);
    const vault = yield* madeFolder(dirname(path));
    const placed = yield* isPlaced(upload);

    // What is there without all of its bytes is a copy of this very file that was cut short, since
    // only this upload has the name, and one request at a time finishes it.
    if (!placed) {
      const part = yield* uploadedFile(partPath(upload.uploadId));

      if (part === null) return yield* new NotAPhotoFolder();

      yield* fs.rename(part, join(vault, basename(path))).pipe(
        Effect.mapError((cause) =>
          // Two mounts of one disk look like one until a file is moved between them.
          errorCode(cause.reason.cause) === "EXDEV" ? new UploadsApart() : storeFailed(cause),
        ),
      );
    }

    // Also for one that was there: a server that died may have moved it and not come to this.
    return yield* Effect.forEach([vault, originals, yield* madeFolder(".")], settle, {
      discard: true,
    });
  });

  /** Where the folder's mark is, in a folder that is there. */
  const markFile = join(photosDir, DISK_MARK);

  const mark = fs.readFileString(markFile).pipe(
    Effect.map((text) => MARK.exec(text)?.groups?.["mark"] ?? null),
    Effect.catchIf(isNotFound, () => Effect.succeed(null)),
    Effect.mapError(storeFailed),
  );

  const writeMark = Effect.fn("PhotoStore.writeMark")(function* (diskId: string) {
    const folder = yield* madeFolder(".");
    const unfinished = `${markFile}.new`;

    yield* fs.writeFileString(unfinished, `${diskId}\n`).pipe(Effect.mapError(storeFailed));
    yield* settle(unfinished);
    yield* fs.rename(unfinished, markFile).pipe(Effect.mapError(storeFailed));
    yield* settle(folder);

    return diskId;
  });

  const removeUnused = Effect.fn("PhotoStore.removeUnused")(function* (path: string) {
    if (DERIVED.test(path)) {
      yield* remove(path);

      return;
    }

    yield* dropFile(path);

    const folder = dirname(path);
    const vault = folder === INCOMING_DIR ? null : yield* realFolder(folder);

    if (vault !== null) {
      yield* Effect.tryPromise({
        try: () => removeIfEmpty(vault),
        catch: (cause) => new PhotoStoreFailed({ reason: errorCode(cause) }),
      });
    }
  });

  return Service.of({
    folderOf: (photoId, version) => join(photosDir, versionFolder(photoId, version)),
    originalOf: (upload) => join(photosDir, originalPath(upload)),
    begin,
    died,
    dropUnfinished,
    dropEarlier,
    remove,
    dropCopies,
    removeUnused,
    newCopy,
    hasRoom,
    spare,
    mark,
    writeMark,
    roomForUploads,
    received,
    append,
    hashOfPart: (uploadId) => hashOf(partPath(uploadId)),
    dropPart: (uploadId) => dropFile(partPath(uploadId)),
    place,
    isPlaced,
    hashOfOriginal: (upload) => hashOf(originalPath(upload)),
  });
});

/** The photos folder of `PHOTOS_DIR`. */
export const layer: Layer.Layer<Service, never, MediaConfig.Service | FileSystem.FileSystem> =
  Layer.effect(Service, make);
