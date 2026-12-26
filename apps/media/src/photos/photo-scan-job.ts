/**
 * The `photos.scan` job (ADR 0032): lists the photos and videos in a library's folders, tells the
 * core of the new, changed, and missing ones, and leaves reading them to the `photos.ingest` jobs
 * the core queues. Like music's scan, it stops before it writes anything when a folder cannot be
 * read, or is empty although the library knows photos in it.
 */
import type { KnownPhoto, ScannedPhoto } from "@lar-media/contracts/models/photos";
import { photoKindOf } from "@lar-media/contracts/photos";
import { SCAN_FAILURE_PREFIXES } from "@lar-media/contracts/scan-failure";
import { PHOTOS_SCANNED_MAX, serverFunctions } from "@lar-media/contracts/server-functions";
import type { Lease } from "@lar-media/contracts/server-functions";
import { Bytes } from "@lar-media/contracts/units";
import { Array as Arr, Effect, FileSystem, Path } from "effect";

import * as CoreJobs from "../core/core-jobs.ts";
import { JobFailed } from "../core/core-jobs.ts";
import { claimScanFolders } from "../core/core-scan.ts";
import * as CoreSession from "../core/core-session.ts";
import { approveFolder, everyFile, leased } from "../core/scan-calls.ts";
import {
  boundsOf,
  KNOWN_CONCURRENCY,
  KNOWN_RANGE,
  type PathRange,
  pathRanges,
} from "../library/path-ranges.ts";
import * as MediaConfig from "../media-config.ts";
import * as Files from "../music/music-files.ts";
import { deniedText, isUnreadable } from "./photo-work.ts";

/** Lists the photos and videos under one folder of a library. */
const listFolder = (folder: string, photosDir: string) =>
  Files.walkTree(folder, (name) => photoKindOf(name) !== null, photosDir).pipe(
    Effect.map((files) =>
      files.map(({ relativePath, size, mtimeMs }): ScannedPhoto => ({
        path: `${folder}/${relativePath}`,
        bytes: Bytes.make(size),
        mtimeMs,
      })),
    ),
    Effect.mapError(
      (error) =>
        new JobFailed({
          message: error.missing
            ? `${SCAN_FAILURE_PREFIXES.rootUnavailable}: ${folder}`
            : `${SCAN_FAILURE_PREFIXES.folderUnreadable}: ${Files.walkFailureOf(error)}`,
          retry: true,
        }),
    ),
  );

/**
 * Fails when a folder holds no photos although the library knows some in it: most likely a drive
 * that is not mounted, whose empty mount point reads fine.
 */
const checkEmpty = (
  folder: string,
  files: ReadonlyArray<ScannedPhoto>,
  known: ReadonlyMap<string, KnownPhoto>,
) =>
  files.length > 0 ||
  !known.values().some((photo) => !photo.missing && Files.isInsideFolder(photo.path, folder))
    ? Effect.void
    : Effect.fail(
        new JobFailed({
          message:
            `${SCAN_FAILURE_PREFIXES.rootUnavailable}: The folder is empty. Is the drive mounted? ` +
            `(${folder}) If its photos were removed on purpose, remove the folder from the library.`,
          retry: false,
        }),
      );

/** Whether the library shows the file as it is on disk now. */
const isShown = (file: ScannedPhoto, known: KnownPhoto | undefined): known is KnownPhoto =>
  known !== undefined &&
  !known.missing &&
  known.bytes === file.bytes &&
  known.mtimeMs === file.mtimeMs;

/** Files opened at once, to see whether Lar may read them by now. */
const OPEN_CONCURRENCY = 16;

/**
 * Those of `files` that Lar still may not read. Only the ones a job was refused are looked at, as
 * giving access changes neither the size nor the time of a file.
 */
const stillDenied = Effect.fnUntraced(function* (
  files: ReadonlyArray<ScannedPhoto>,
  known: ReadonlyMap<string, KnownPhoto>,
) {
  const refused = files.filter(({ path }) => known.get(path)?.denied === true);

  const denied = yield* Effect.filter(refused, ({ path }) => isUnreadable(path), {
    concurrency: OPEN_CONCURRENCY,
  });

  return new Set(denied.map(({ path }) => path));
});

/** The handler of `photos.scan`, for the server's `photos` pool. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const config = yield* MediaConfig.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const approve = (folder: string) =>
    approveFolder(folder).pipe(
      Effect.provideService(MediaConfig.Service, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  const claim = (lease: Lease, folders: ReadonlyArray<string>) =>
    claimScanFolders(session, lease, "photos", folders);

  const knownIn = (lease: Lease, range: PathRange) =>
    everyFile((cursor) =>
      leased(session.call(serverFunctions.photosKnown, { lease, cursor, ...boundsOf(range) })),
    );

  return CoreJobs.handler({
    kind: "photos.scan",
    run: Effect.fn("PhotoScanJob.run")(function* ({ lease, payload }, report) {
      const target = yield* session
        .call(serverFunctions.scanTarget, { lease, kind: "photos" })
        .pipe(leased);

      yield* Effect.forEach(target.folders, approve, { discard: true });
      yield* claim(lease, target.folders);
      yield* report({ done: 0, total: null, message: "Listing files" });

      const listed = yield* Effect.forEach(target.folders, (folder) =>
        listFolder(folder, config.photosDir).pipe(
          Effect.map((files) => ({ folder, files })),
          Effect.annotateLogs({ libraryId: target.libraryId }),
        ),
      );

      const files = listed.flatMap((one) => one.files);
      const found = `Found ${String(files.length)} files`;

      const ranges = pathRanges(
        files.map((file) => file.path),
        KNOWN_RANGE,
      );

      let compared = 0;

      const pages = yield* Effect.forEach(
        ranges,
        (range) =>
          knownIn(lease, range).pipe(
            Effect.tap(() => {
              compared += 1;

              return report({
                done: compared,
                total: ranges.length,
                message: `${found}, comparing`,
              });
            }),
          ),
        { concurrency: KNOWN_CONCURRENCY },
      );

      const known = new Map(pages.flat().map((photo) => [photo.path, photo]));

      yield* Effect.forEach(listed, (one) => checkEmpty(one.folder, one.files, known), {
        discard: true,
      });

      const reread = payload.mode === "full";
      const denied = yield* stillDenied(files, known);

      if (denied.size > 0) {
        yield* Effect.logWarning("PhotoScanJob.permission_denied").pipe(
          Effect.annotateLogs({ libraryId: target.libraryId, files: denied.size }),
        );
      }

      const changed = files.filter((file) => {
        const before = known.get(file.path);

        if (!isShown(file, before)) return true;

        return !denied.has(file.path) && (reread || before.unread || before.denied);
      });

      const seen = new Set(files.map((file) => file.path));

      const missing = [...known.values()].flatMap((photo) =>
        photo.missing || seen.has(photo.path) ? [] : [photo.path],
      );

      const total = changed.length + missing.length;
      let done = 0;
      let added = 0;
      let reading = 0;

      const saved = (count: number) => {
        done += count;

        return report({
          done,
          total,
          message: `Saved ${String(done)} of ${String(total)} changes`,
        });
      };

      for (const batch of Arr.chunksOf(changed, PHOTOS_SCANNED_MAX)) {
        const answer = yield* leased(
          session.call(serverFunctions.photosUpsert, { lease, files: batch, reread }),
        );

        added += answer.added;
        reading += answer.reading;
        yield* saved(batch.length);
      }

      for (const batch of Arr.chunksOf(missing, PHOTOS_SCANNED_MAX)) {
        yield* leased(session.call(serverFunctions.photosMissing, { lease, paths: batch }));
        yield* saved(batch.length);
      }

      return [
        `${String(files.length)} files`,
        `${String(added)} added`,
        `${String(reading)} to read`,
        `${String(missing.length)} missing`,
        ...(denied.size === 0 ? [] : [deniedText(denied.size)]),
      ].join(", ");
    }),
  });
});
