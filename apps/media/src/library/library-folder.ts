/**
 * Which folders of the server a library may list, whatever its kind: those inside `LIBRARY_ROOTS`
 * and apart from `PHOTOS_DIR`, which holds people's vaults and what Lar makes itself.
 */
import { SCAN_FAILURE_PREFIXES } from "@lar-media/contracts/scan-failure";
import { Effect, FileSystem, Match, Option, Path, type PlatformError, Schema } from "effect";

import * as MediaConfig from "../media-config.ts";
import { foldersOverlap } from "../platform/folder-identity.ts";

/** The server may not list the library folder, wherever it leads. */
export class LibraryRootNotApproved extends Schema.TaggedError<
  LibraryRootNotApproved,
  { readonly brand: unique symbol }
>()("LibraryRootNotApproved", {
  root: Schema.String,
  because: Schema.Literals(["is outside LIBRARY_ROOTS", "overlaps PHOTOS_DIR, Lar's own folder"]),
}) {
  override get message(): string {
    return `${SCAN_FAILURE_PREFIXES.rootNotApproved}: ${this.root} ${this.because}`;
  }
}

/** The library folder cannot be read right now. Its files are not marked missing. */
export class LibraryRootUnavailable extends Schema.TaggedError<
  LibraryRootUnavailable,
  { readonly brand: unique symbol }
>()("LibraryRootUnavailable", {
  root: Schema.String,
  reason: Schema.Literals([
    "missing",
    "not-a-directory",
    "permission-denied",
    "unreadable",
    "empty",
  ]),
}) {
  override get message(): string {
    return `${SCAN_FAILURE_PREFIXES.rootUnavailable}: ${this.root} (${this.reason}); known files were left untouched`;
  }
}

/** Why the file system refused a folder or file, for a scan's failure. */
export const platformReason = (
  error: PlatformError.PlatformError,
): "missing" | "permission-denied" | "unreadable" =>
  Match.value(error.reason).pipe(
    Match.tag("NotFound", () => "missing" as const),
    Match.tag("PermissionDenied", () => "permission-denied" as const),
    Match.orElse(() => "unreadable" as const),
  );

const isWithin = (root: string, candidate: string, separator: string): boolean =>
  candidate === root ||
  candidate.startsWith(root.endsWith(separator) ? root : `${root}${separator}`);

/**
 * The real path of a library folder a scan may read: one that resolves, is a folder, lies inside
 * `LIBRARY_ROOTS`, and neither holds `PHOTOS_DIR` nor lies in it. Every scan checks this before it
 * claims the folder, so a missing or unapproved folder fails the same way either side of the claim.
 */
export const openLibraryFolder = Effect.fn("LibraryFolder.open")(function* (root: string) {
  const config = yield* MediaConfig.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const real = yield* fs
    .realPath(root)
    .pipe(
      Effect.mapError(
        (error) => new LibraryRootUnavailable({ root, reason: platformReason(error) }),
      ),
    );

  const approved = yield* Effect.forEach(config.libraryRoots, (one) =>
    fs.realPath(one).pipe(Effect.option),
  );

  if (!approved.some((one) => Option.isSome(one) && isWithin(one.value, real, path.sep))) {
    return yield* new LibraryRootNotApproved({ root, because: "is outside LIBRARY_ROOTS" });
  }

  const unreadable = () => new LibraryRootUnavailable({ root, reason: "unreadable" });
  const info = yield* fs.stat(real).pipe(Effect.mapError(unreadable));

  if (info.type !== "Directory") {
    return yield* new LibraryRootUnavailable({ root, reason: "not-a-directory" });
  }

  const overlaps = yield* Effect.tryPromise({
    try: () => foldersOverlap(real, config.photosDir),
    catch: unreadable,
  });

  return overlaps
    ? yield* new LibraryRootNotApproved({ root, because: "overlaps PHOTOS_DIR, Lar's own folder" })
    : real;
});
