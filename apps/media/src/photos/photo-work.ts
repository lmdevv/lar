/**
 * What reads originals shares: opening a photo's original on disk, and waiting while the server
 * cannot work on photos.
 */
import { join } from "node:path";

import type { PhotoToRead } from "@lar-media/contracts/models/photos";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { Lease } from "@lar-media/contracts/server-functions";
import { EpochMillis } from "@lar-media/contracts/units";
import { Data, Duration, Effect, FileSystem, type Scope } from "effect";

import { Settled } from "../core/core-jobs.ts";
import { leased } from "../core/scan-calls.ts";
import type * as CoreSession from "../core/core-session.ts";
import type * as MediaConfig from "../media-config.ts";
import * as Files from "../music/music-files.ts";
import { isDenied, openFile, type OpenedFile } from "../platform/opened-file.ts";
import * as PhotoFiles from "./photo-files.ts";
import type * as PhotoStore from "./photo-store.ts";

/** How long the photo jobs wait when the server cannot do them. */
const HOLD = Duration.minutes(10);

/** The end of a file's name that says its format. */
const EXTENSION = /\.[0-9a-z]{1,8}$/iu;

/** A photo's original cannot be read, for a `reason` that names no path. */
export class NoOriginal extends Data.TaggedError("NoOriginal")<{
  /**
   * `moved`: it is not where the core has it, or not as the core has it. A library's file changed or
   * went away, which its next scan finds, or a vault's file is gone. `permission-denied`: the
   * disk's permissions keep Lar from it.
   */
  readonly reason: "moved" | "permission-denied";
}> {}

/** A photo's original, open. */
export interface Original {
  /** Opens this very file, whatever took its place since, for as long as the original is open. */
  readonly path: string;
  /** Whether it is still as the core has it: one written to while it was read is not. */
  readonly unchanged: Effect.Effect<boolean>;
}

/** Opens the file at `path` until the scope ends. */
const open = (path: string) =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => openFile(path),
      catch: (cause) => new NoOriginal({ reason: isDenied(cause) ? "permission-denied" : "moved" }),
    }),
    ({ close }) => Effect.promise(close).pipe(Effect.ignoreCause),
  );

/** Whether Lar has no permission to read the file at `path`, by an attempt to open it. */
export const isUnreadable = (path: string): Effect.Effect<boolean> =>
  Effect.scoped(open(path)).pipe(
    Effect.as(false),
    Effect.catch(({ reason }) => Effect.succeed(reason === "permission-denied")),
  );

/** Whether an open file is in one of `folders`; one that is not there holds none. */
const isInOneOf = (file: OpenedFile, folders: ReadonlyArray<string>): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const found = await Promise.all(folders.map((folder) => file.isIn(folder).catch(() => false)));

    return found.includes(true);
  });

/**
 * Opens a photo's original until the scope ends, once, and checks the file it opened: a library's
 * lies inside the library's folder and `LIBRARY_ROOTS`, never in `PHOTOS_DIR`, with the size and
 * change time the scan saw; a vault's lies in `PHOTOS_DIR`, with the size that was uploaded. A path
 * may lead elsewhere the next moment, such as to another person's photo, so whoever reads the
 * original, or serves it, opens `Original.path` and never the file's own.
 */
export const openOriginal = Effect.fn("PhotoWork.openOriginal")(function* (
  { source, name, bytes }: PhotoToRead,
  store: PhotoStore.Interface,
  { libraryRoots, photosDir }: MediaConfig.Interface,
): Effect.fn.Return<Original, NoOriginal, Scope.Scope> {
  const isFile = source.kind === "file";
  const path = isFile ? source.path : store.originalOf({ ...source, name });

  const file = yield* open(path);

  const isAsKnown = Effect.tryPromise({
    try: file.state,
    catch: () => new NoOriginal({ reason: "moved" }),
  }).pipe(
    Effect.map(
      (now) => now.isFile && now.size === bytes && (!isFile || now.mtimeMs === source.mtimeMs),
    ),
    Effect.orElseSucceed(() => false),
  );

  const inPhotosDir = yield* isInOneOf(file, [photosDir]);

  const isInPlace = isFile
    ? !inPhotosDir &&
      (yield* isInOneOf(
        file,
        source.folders.filter((folder) => Files.isInsideFolder(path, folder)),
      )) &&
      (yield* isInOneOf(file, libraryRoots))
    : inPhotosDir;

  return isInPlace && (yield* isAsKnown)
    ? { path: file.path, unchanged: isAsKnown }
    : yield* new NoOriginal({ reason: "moved" });
});

/** An open original, and the photo it is of. */
export interface OpenedPhoto {
  readonly photo: PhotoToRead;
  readonly original: Original;
}

/**
 * What a photo with no original comes to, for the core. A vault's original is Lar's own, which
 * nothing else moves or closes, so it failed.
 */
export const outcomeOf = (
  { source }: PhotoToRead,
  { reason }: NoOriginal,
): "left" | "denied" | "failed" => {
  if (source.kind === "upload") return "failed";

  return reason === "moved" ? "left" : "denied";
};

/** How many files Lar may not read, for a job's message. */
export const deniedText = (count: number): string =>
  `${String(count)} that Lar has no permission to read`;

const cannotLink = (cause: unknown) => new PhotoFiles.PhotoWorkFailed({ cause });

/**
 * Reads the metadata of open originals (`PhotoFiles.read`), for `PhotoFiles.derive` to use until the
 * scope ends. Each goes by a link that ends as the photo's name does: exiftool tells most RAW formats
 * from a TIFF by that alone.
 */
export const readOriginals = Effect.fn("PhotoWork.readOriginals")(function* (
  files: PhotoFiles.Interface,
  opened: ReadonlyArray<OpenedPhoto>,
) {
  const fs = yield* FileSystem.FileSystem;

  const folder = yield* fs
    .makeTempDirectoryScoped({ prefix: "photo-originals-" })
    .pipe(Effect.mapError(cannotLink));

  const linked = yield* Effect.forEach(opened, ({ photo, original }, index) => {
    const path = join(folder, `${String(index)}${EXTENSION.exec(photo.name)?.[0] ?? ""}`);

    return fs
      .symlink(original.path, path)
      .pipe(
        Effect.mapError(cannotLink),
        Effect.as({ path, name: photo.name, modifiedAt: EpochMillis.make(photo.modifiedAt) }),
      );
  });

  return yield* files.read(linked);
});

/** Puts the job back and pauses its kind, as the server cannot work on photos now. */
export const holdBack = (session: CoreSession.Interface, lease: Lease) =>
  Effect.logWarning("PhotoWork.held").pipe(
    Effect.andThen(
      session
        .call(serverFunctions.photosHold, { lease, pauseMs: Duration.toMillis(HOLD) })
        .pipe(leased),
    ),
    Effect.as(new Settled({ outcome: "held" })),
  );
