/**
 * The `music.scan` job on the core's worker protocol (ADR 0012, ADR 0024): the folders under the
 * lease, each checked against `LIBRARY_ROOTS` and claimed by identity so no two libraries list one
 * folder through two paths, then music's scan over the core's music scanner functions, every write
 * carrying the lease. A scan takes its turn in music's art lane, so no artwork collection runs
 * beside it; after it, finished or not, the artwork its writes released is collected.
 */
import type { KnownArtistSidecar } from "@lar-media/contracts/models/music";
import { SCAN_FAILURE_PREFIXES } from "@lar-media/contracts/scan-failure";
import { SCANNER_BATCH_MAX, serverFunctions } from "@lar-media/contracts/server-functions";
import type { Lease } from "@lar-media/contracts/server-functions";
import { Duration, Effect, FileSystem, Match, Path, Ref, Schedule } from "effect";

import * as CoreJobs from "../core/core-jobs.ts";
import { JobFailed } from "../core/core-jobs.ts";
import type { JobStopped } from "../core/core-jobs.ts";
import { claimScanFolders, sendAll } from "../core/core-scan.ts";
import { approveFolder, everyFile, leased } from "../core/scan-calls.ts";
import * as CoreSession from "../core/core-session.ts";
import * as MediaConfig from "../media-config.ts";
import { boundsOf } from "../library/path-ranges.ts";
import * as MusicArt from "./music-art.ts";
import { describeScan, scanLibrary } from "./music-scan.ts";
import type { LibraryEmpty, LibraryUnavailable, ScanCatalog, ScanProgress } from "./music-scan.ts";

const PROGRESS_EVERY = Duration.seconds(2);

/** The core's music scanner functions under one scan's lease. */
const catalogOf = (
  session: CoreSession.Interface,
  lease: Lease,
): ScanCatalog<JobFailed | JobStopped> => {
  return {
    known: (range, credits) =>
      everyFile((cursor) =>
        leased(
          session.call(serverFunctions.musicKnown, { lease, cursor, credits, ...boundsOf(range) }),
        ),
      ),
    upsert: (tracks) =>
      sendAll(tracks, SCANNER_BATCH_MAX, (batch) =>
        leased(session.call(serverFunctions.musicUpsert, { lease, tracks: batch })),
      ).pipe(Effect.map((answers) => answers.flatMap(({ answer }) => answer.released))),
    move: (moves) =>
      sendAll(moves, SCANNER_BATCH_MAX, (batch) =>
        leased(session.call(serverFunctions.musicMove, { lease, moves: batch })),
      ).pipe(
        Effect.map((answers) => ({
          moved: answers.reduce((sum, { answer }) => sum + answer.moved, 0),
          released: answers.flatMap(({ answer }) => answer.released),
        })),
      ),
    missing: (paths) =>
      sendAll(paths, SCANNER_BATCH_MAX, (batch) =>
        leased(session.call(serverFunctions.musicMissing, { lease, paths: batch })),
      ).pipe(Effect.map((answers) => answers.flatMap(({ answer }) => answer.released))),
    lyrics: (tracks) =>
      sendAll(tracks, SCANNER_BATCH_MAX, (batch) =>
        leased(session.call(serverFunctions.musicLyrics, { lease, tracks: batch })),
      ).pipe(Effect.asVoid),
    knownArtistSidecars: Effect.suspend(() => {
      const pages = (
        cursor: string | null,
        found: ReadonlyArray<KnownArtistSidecar>,
      ): Effect.Effect<ReadonlyArray<KnownArtistSidecar>, JobFailed | JobStopped> =>
        leased(
          session.call(serverFunctions.musicScannerKnownArtistSidecars, { lease, cursor }),
        ).pipe(
          Effect.flatMap((page) =>
            page.isDone
              ? Effect.succeed([...found, ...page.sidecars])
              : pages(page.continueCursor, [...found, ...page.sidecars]),
          ),
        );

      return pages(null, []);
    }),
    syncArtistSidecars: (updates) =>
      sendAll(updates, 200, (batch) =>
        leased(session.call(serverFunctions.musicScannerArtistSidecars, { lease, updates: batch })),
      ).pipe(Effect.map((answers) => answers.flatMap(({ answer }) => answer.released))),
  };
};

const scanFailure = (error: LibraryUnavailable | LibraryEmpty) =>
  Match.value(error).pipe(
    Match.tag(
      "LibraryEmpty",
      (empty) =>
        new JobFailed({
          message: `${SCAN_FAILURE_PREFIXES.rootUnavailable}: ${empty.message}`,
          retry: false,
        }),
    ),
    Match.tag(
      "LibraryUnavailable",
      (failed) =>
        new JobFailed({
          message: `${SCAN_FAILURE_PREFIXES.folderUnreadable}: ${failed.message}`,
          retry: true,
        }),
    ),
    Match.exhaustive,
  );

/** The music scan's handler, for the server's `music` pool. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const art = yield* MusicArt.Service;

  const config = yield* MediaConfig.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  // The services a run needs, provided one by one: the layer's whole context holds its own scope,
  // which would stand in for the run's.
  const services = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(MediaConfig.Service, config),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  return CoreJobs.handler({
    kind: "music.scan",
    run: Effect.fn("MusicScanJob.run")(function* (job, report) {
      const { lease } = job;

      const target = yield* session
        .call(serverFunctions.scanTarget, { lease, kind: "music" })
        .pipe(leased);

      yield* Effect.forEach(target.folders, approveFolder, { discard: true });

      yield* claimScanFolders(session, lease, "music", target.folders);

      const progress = yield* Ref.make<ScanProgress>({ done: 0, total: null, message: "Starting" });

      const publish = Ref.get(progress).pipe(
        Effect.flatMap((current) =>
          report({ done: current.done, total: current.total, message: current.message }),
        ),
      );

      const scan = scanLibrary(
        {
          libraryId: target.libraryId,
          folders: target.folders,
          dataDir: config.dataDir,
          photosDir: config.photosDir,
          mode: job.payload.mode ?? "incremental",
        },
        catalogOf(session, lease),
        progress,
        art.released,
      );

      const summary = yield* art.scanning(scan).pipe(
        Effect.catchTags({
          LibraryEmpty: (error) => Effect.fail(scanFailure(error)),
          LibraryUnavailable: (error) => Effect.fail(scanFailure(error)),
        }),
        Effect.raceFirst(
          publish.pipe(
            Effect.repeat(Schedule.spaced(PROGRESS_EVERY)),
            Effect.andThen(Effect.never),
          ),
        ),
        Effect.ensuring(art.collectReleased),
      );

      yield* publish;

      return describeScan(summary);
    }, services),
  });
});
