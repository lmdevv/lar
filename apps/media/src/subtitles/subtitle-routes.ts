import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Internal, NotFound, Unauthenticated } from "@lar-media/contracts/errors";
import type { MediaFileId } from "@lar-media/contracts/ids";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Effect, FileSystem, Layer, Option, Path, Predicate, Semaphore } from "effect";
import * as CoreSession from "../core/core-session.ts";
import * as DiskCache from "../disk-cache.ts";
import { commandRoute } from "../http/command-routes.ts";
import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import { modifiedAtMs } from "../platform/file-info.ts";
import * as MovieHash from "./moviehash.ts";
import * as OpenSubtitles from "./opensubtitles.ts";
import * as SubtitleSync from "./subtitle-sync.ts";

const storageFailure = () =>
  new Internal({ message: "Could not store subtitles in the server data folder." });

const signedIn = () => new Unauthenticated({ message: "Sign in again." });

const SUBTITLE_CACHE_NAMESPACE = "subtitles";

/** Only explicit editor searches and downloads can contact OpenSubtitles. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const core = yield* CoreSession.Service;
    const config = yield* MediaConfig.Service;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tools = yield* MediaTools.Service;
    const resolver = yield* FileResolver.Service;
    const cache = yield* Effect.serviceOption(DiskCache.Service);
    const downloads = yield* Semaphore.make(1);
    const syncWork = yield* Semaphore.make(1);
    const fileWrites = yield* Semaphore.make(1);
    const dir = join(config.dataDir, "downloaded-subtitles");

    const key = Effect.fromOption(config.openSubtitlesKey).pipe(
      Effect.mapError(() => new Internal({ message: "OpenSubtitles is disabled on this server." })),
    );

    const vttPathOf = (id: string): string => join(dir, `${id}.vtt`);

    const rawPathOf = (id: string): string => join(dir, `${id}.raw.vtt`);

    const invalidateSubtitleCache = (vttPath: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        if (Option.isNone(cache) || cache.value.remove === undefined) return;

        const info = yield* fs.stat(vttPath).pipe(Effect.option);

        if (Option.isNone(info)) return;

        const cacheKey = `sidecar:${vttPath}:${String(info.value.size)}:${modifiedAtMs(info.value)}`;

        yield* cache.value.remove(SUBTITLE_CACHE_NAMESPACE, cacheKey);
      });

    const writeAtomic = (targetPath: string, content: string): Effect.Effect<void, Internal> =>
      Effect.gen(function* () {
        const temporary = `${targetPath}.${randomUUID()}.part`;

        yield* fs.writeFileString(temporary, content, { flag: "wx" }).pipe(
          Effect.andThen(fs.rename(temporary, targetPath)),
          Effect.tapError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)),
          Effect.mapError(storageFailure),
        );
      });

    const erase = (id: string) =>
      invalidateSubtitleCache(vttPathOf(id)).pipe(
        Effect.andThen(
          fs.remove(vttPathOf(id), { force: true }).pipe(Effect.mapError(storageFailure)),
        ),
        Effect.andThen(
          fs.remove(rawPathOf(id), { force: true }).pipe(Effect.mapError(storageFailure)),
        ),
      );

    const resolveChecked = (fileId: MediaFileId) =>
      FileResolver.resolveInsideRoots(fileId, { sidecars: false }).pipe(
        Effect.provideService(FileResolver.Service, resolver),
        Effect.provideService(MediaConfig.Service, config),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );

    const moviehashFor = (checked: Option.Option<FileResolver.CheckedMediaFile>) =>
      Option.isSome(checked)
        ? MovieHash.computeMovieHash(checked.value.path).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.map(Option.getOrUndefined),
          )
        : Effect.undefined;

    yield* commandRoute(
      "subtitles.search",
      Effect.fn("Subtitles.search")(function* ({ fileId, language }, { sessionId }) {
        if (sessionId === undefined) return yield* signedIn();

        const target = yield* core.call(serverFunctions.subtitleTarget, {
          sessionId,
          fileId,
          edit: true,
        });

        const checked = yield* resolveChecked(fileId).pipe(Effect.option);
        const hash = yield* moviehashFor(checked);

        return yield* OpenSubtitles.search(yield* key, target, language, hash);
      }),
    );
    yield* commandRoute(
      "subtitles.download",
      Effect.fn("Subtitles.download")(
        function* ({ fileId, providerId, language }, { sessionId }) {
          if (sessionId === undefined) return yield* signedIn();

          const target = yield* core.call(serverFunctions.subtitleTarget, {
            sessionId,
            fileId,
            edit: true,
          });

          const existing = target.tracks.find((t) => t.providerId === providerId);

          if (existing !== undefined) return existing;
          const credential = yield* key;
          const checked = yield* resolveChecked(fileId).pipe(Effect.option);
          const hash = yield* moviehashFor(checked);
          const matches = yield* OpenSubtitles.search(credential, target, language, hash);
          const match = matches.find((t) => t.providerId === providerId);

          if (match === undefined)
            return yield* new NotFound({
              message: "This subtitle is no longer listed for this file. Search again.",
            });
          const text = yield* OpenSubtitles.download(credential, providerId);
          const id = "d" + randomUUID().replaceAll("-", "");
          yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(storageFailure));

          const temp = yield* fs
            .makeTempDirectoryScoped({ directory: dir })
            .pipe(Effect.mapError(storageFailure));

          const source = join(temp, "track.srt");
          yield* fs.writeFileString(source, text).pipe(Effect.mapError(storageFailure));

          const rawVtt = yield* tools
            .ffmpeg(
              ["-nostdin", "-v", "error", "-f", "srt", "-i", source, "-f", "webvtt", "pipe:1"],
              { timeout: config.fileScanTimeout },
            )
            .pipe(
              Effect.mapError(() => new Internal({ message: "Cannot convert this subtitle." })),
            );

          if (!rawVtt.includes(" --> "))
            return yield* new Internal({ message: "This subtitle has no cues." });

          const finalVtt =
            Option.isSome(checked) && match.moviehashMatch !== true
              ? yield* syncWork.withPermits(1)(
                  SubtitleSync.syncWebVtt(checked.value, rawVtt).pipe(
                    Effect.provideService(MediaTools.Service, tools),
                    Effect.provideService(MediaConfig.Service, config),
                    Effect.tap((outcome) =>
                      Effect.logInfo("Subtitles.auto_sync", {
                        fileId,
                        id,
                        status: outcome.status,
                        method: outcome.method,
                        offsetMs: outcome.offsetMs,
                        rateScale: outcome.rateScale,
                        splits: outcome.splits.length,
                        confidence: outcome.confidence,
                      }),
                    ),
                    Effect.map((outcome) => outcome.vtt),
                  ),
                )
              : rawVtt;

          return yield* fileWrites.withPermits(1)(
            Effect.gen(function* () {
              yield* fs
                .writeFileString(rawPathOf(id), rawVtt, { flag: "wx" })
                .pipe(Effect.mapError(storageFailure));

              yield* fs.writeFileString(vttPathOf(id), finalVtt, { flag: "wx" }).pipe(
                Effect.tapError(() => erase(id).pipe(Effect.ignore)),
                Effect.mapError(storageFailure),
              );

              const saved = yield* core
                .call(serverFunctions.changeSubtitle, {
                  fileId,
                  sessionId,
                  titleId: target.titleId,
                  episodeId: target.episodeId,
                  change: {
                    id,
                    providerId: match.providerId,
                    language: match.language,
                    title: match.title,
                    hearingImpaired: match.hearingImpaired,
                  },
                })
                .pipe(
                  Effect.tapErrorTag(
                    ["Forbidden", "Unauthenticated", "NotFound", "Conflict", "InvalidArgs"],
                    () => erase(id),
                  ),
                );

              if (saved?.id !== id) yield* erase(id);

              if (saved === null) return yield* storageFailure();
              yield* resolver.invalidate?.(fileId) ?? Effect.void;

              return saved;
            }),
          );
        },
        Effect.scoped,
        downloads.withPermits(1),
      ),
    );
    yield* commandRoute(
      "subtitles.sync",
      Effect.fn("Subtitles.sync")(function* ({ fileId, id, mode }, { sessionId }) {
        if (sessionId === undefined) return yield* signedIn();

        const target = yield* core.call(serverFunctions.subtitleTarget, {
          sessionId,
          fileId,
          edit: true,
        });

        if (!target.tracks.some((t) => t.id === id))
          return yield* new NotFound({ message: "No such downloaded subtitle." });

        const vttPath = vttPathOf(id);
        const rawPath = rawPathOf(id);
        const existingRaw = yield* fs.readFileString(rawPath).pipe(Effect.option);
        const existingVtt = yield* fs.readFileString(vttPath).pipe(Effect.option);

        const rawVtt = Option.isSome(existingRaw)
          ? existingRaw.value
          : Option.isSome(existingVtt)
            ? existingVtt.value
            : undefined;

        if (rawVtt === undefined)
          return yield* new NotFound({ message: "Downloaded subtitle file is missing." });

        const selectedMode = mode ?? "auto";

        if (selectedMode === "reset") {
          return yield* fileWrites.withPermits(1)(
            Effect.gen(function* () {
              const refreshedTarget = yield* core.call(serverFunctions.subtitleTarget, {
                sessionId,
                fileId,
                edit: true,
              });

              if (!refreshedTarget.tracks.some((t) => t.id === id))
                return yield* new NotFound({ message: "No such downloaded subtitle." });

              if (Option.isNone(existingRaw)) {
                const rawStillMissing = Option.isNone(
                  yield* fs.readFileString(rawPath).pipe(Effect.option),
                );

                if (rawStillMissing) {
                  yield* writeAtomic(rawPath, rawVtt);
                }
              }

              yield* invalidateSubtitleCache(vttPath);
              yield* writeAtomic(vttPath, rawVtt);
              yield* resolver.invalidate?.(fileId) ?? Effect.void;

              return {
                status: "reset" as const,
                method: "reset" as const,
                offsetMs: 0,
                rateScale: 1,
                splits: [],
                confidence: 1,
                baselineScore: 0,
                alignedScore: 0,
              };
            }),
          );
        }

        const checked = yield* resolveChecked(fileId).pipe(
          Effect.mapError((error) =>
            Predicate.isTagged(error, "MediaFileNotFound")
              ? new NotFound({ message: "The media file is not available on disk." })
              : new Internal({ message: "Could not resolve the media file." }),
          ),
        );

        const outcome = yield* syncWork.withPermits(1)(
          SubtitleSync.syncWebVtt(checked, rawVtt).pipe(
            Effect.provideService(MediaTools.Service, tools),
            Effect.provideService(MediaConfig.Service, config),
          ),
        );

        return yield* fileWrites.withPermits(1)(
          Effect.gen(function* () {
            const refreshedTarget = yield* core.call(serverFunctions.subtitleTarget, {
              sessionId,
              fileId,
              edit: true,
            });

            if (!refreshedTarget.tracks.some((t) => t.id === id))
              return yield* new NotFound({ message: "No such downloaded subtitle." });

            if (Option.isNone(existingRaw)) {
              const rawStillMissing = Option.isNone(
                yield* fs.readFileString(rawPath).pipe(Effect.option),
              );

              if (rawStillMissing) {
                yield* writeAtomic(rawPath, rawVtt);
              }
            }

            const currentVtt = yield* fs.readFileString(vttPath).pipe(Effect.option);

            if (
              outcome.status === "aligned" ||
              (outcome.status === "already-synced" &&
                Option.isSome(currentVtt) &&
                currentVtt.value !== rawVtt)
            ) {
              yield* invalidateSubtitleCache(vttPath);
              yield* writeAtomic(vttPath, outcome.vtt);
              yield* resolver.invalidate?.(fileId) ?? Effect.void;
            }

            return {
              status: outcome.status,
              method: outcome.method,
              offsetMs: outcome.offsetMs,
              rateScale: outcome.rateScale,
              splits: outcome.splits,
              confidence: outcome.confidence,
              baselineScore: outcome.baselineScore,
              alignedScore: outcome.alignedScore,
            };
          }),
        );
      }),
    );
    yield* commandRoute(
      "subtitles.remove",
      Effect.fn("Subtitles.remove")(function* ({ fileId, id }, { sessionId }) {
        if (sessionId === undefined) return yield* signedIn();

        return yield* fileWrites.withPermits(1)(
          Effect.gen(function* () {
            const target = yield* core.call(serverFunctions.subtitleTarget, {
              sessionId,
              fileId,
              edit: true,
            });

            if (!target.tracks.some((t) => t.id === id))
              return yield* new NotFound({ message: "No such downloaded subtitle." });
            yield* core.call(serverFunctions.changeSubtitle, {
              fileId,
              sessionId,
              titleId: target.titleId,
              episodeId: target.episodeId,
              change: { remove: id },
            });
            yield* resolver.invalidate?.(fileId) ?? Effect.void;
            yield* erase(id);

            return { ok: true } as const;
          }),
        );
      }),
    );
  }),
);
