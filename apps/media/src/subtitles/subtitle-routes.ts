import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Internal, InvalidArgs, NotFound, Unauthenticated } from "@lar-media/contracts/errors";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import {
  isIdentityTimingTransform,
  type TimingTransform,
} from "@lar-media/contracts/timing-transform";
import { Effect, FileSystem, Layer, Option, Path, Predicate, Semaphore } from "effect";
import * as CoreSession from "../core/core-session.ts";
import { commandRoute } from "../http/command-routes.ts";
import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import { computeMovieHash } from "./moviehash.ts";
import * as OpenSubtitles from "./opensubtitles.ts";
import { estimateSubtitleTiming } from "./timing-estimator.ts";

const storageFailure = () =>
  new Internal({ message: "Could not store subtitles in the server data folder." });

const signedIn = () => new Unauthenticated({ message: "Sign in again." });

/** Only explicit editor searches and downloads can contact OpenSubtitles. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const core = yield* CoreSession.Service;
    const config = yield* MediaConfig.Service;
    const fs = yield* FileSystem.FileSystem;
    const pathService = yield* Path.Path;
    const tools = yield* MediaTools.Service;
    const resolver = yield* FileResolver.Service;
    const provider = yield* OpenSubtitles.Client;
    const downloads = yield* Semaphore.make(1);
    const timingPermits = yield* Semaphore.make(1);
    const dir = join(config.dataDir, "downloaded-subtitles");

    const resolveChecked = (fileId: Parameters<typeof FileResolver.resolveInsideRoots>[0]) =>
      FileResolver.resolveInsideRoots(fileId, { sidecars: true }).pipe(
        Effect.provideService(FileResolver.Service, resolver),
        Effect.provideService(MediaConfig.Service, config),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );

    const estimateFor = (checked: FileResolver.CheckedMediaFile, vtt: string) =>
      timingPermits.withPermits(1)(
        estimateSubtitleTiming(checked, vtt).pipe(
          Effect.provideService(MediaTools.Service, tools),
          Effect.provideService(MediaConfig.Service, config),
        ),
      );

    const key = Effect.fromOption(config.openSubtitlesKey).pipe(
      Effect.mapError(() => new Internal({ message: "OpenSubtitles is disabled on this server." })),
    );

    const erase = (id: string) =>
      fs.remove(join(dir, id + ".vtt"), { force: true }).pipe(Effect.mapError(storageFailure));

    const checkedAndHash = Effect.fnUntraced(function* (
      fileId: Parameters<typeof FileResolver.resolveInsideRoots>[0],
    ) {
      const checked = yield* resolveChecked(fileId).pipe(Effect.option);

      if (Option.isNone(checked)) {
        return { checked: Option.none<FileResolver.CheckedMediaFile>(), moviehash: undefined };
      }

      const hash = yield* computeMovieHash(checked.value.path).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
      );

      return { checked, moviehash: Option.getOrUndefined(hash) };
    });

    yield* commandRoute(
      "subtitles.search",
      Effect.fn("Subtitles.search")(function* ({ fileId, language }, { sessionId }) {
        if (sessionId === undefined) return yield* signedIn();

        const target = yield* core.call(serverFunctions.subtitleTarget, {
          sessionId,
          fileId,
          edit: true,
        });

        const { moviehash } = yield* checkedAndHash(fileId);

        return yield* provider.search(yield* key, target, language, moviehash);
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
          const { checked, moviehash } = yield* checkedAndHash(fileId);
          const matches = yield* provider.search(credential, target, language, moviehash);
          const match = matches.find((t) => t.providerId === providerId);

          if (match === undefined)
            return yield* new NotFound({
              message: "This subtitle is no longer listed for this file. Search again.",
            });
          const text = yield* provider.download(credential, providerId);
          const id = "d" + randomUUID().replaceAll("-", "");
          yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.mapError(storageFailure));

          const temp = yield* fs
            .makeTempDirectoryScoped({ directory: dir })
            .pipe(Effect.mapError(storageFailure));

          const source = join(temp, "track.srt");
          yield* fs.writeFileString(source, text).pipe(Effect.mapError(storageFailure));

          const vtt = yield* tools
            .ffmpeg(
              ["-nostdin", "-v", "error", "-f", "srt", "-i", source, "-f", "webvtt", "pipe:1"],
              { timeout: config.fileScanTimeout },
            )
            .pipe(
              Effect.mapError(() => new Internal({ message: "Cannot convert this subtitle." })),
            );

          if (!vtt.includes(" --> "))
            return yield* new Internal({ message: "This subtitle has no cues." });
          yield* fs
            .writeFileString(join(dir, id + ".vtt"), vtt, { flag: "wx" })
            .pipe(Effect.mapError(storageFailure));

          // Skip redundant audio auto-estimation when OpenSubtitles already confirmed an exact moviehash match.
          const estimated =
            match.moviehashMatch === true || Option.isNone(checked)
              ? ({ status: "low-confidence", confidence: 0 } as const)
              : yield* estimateFor(checked.value, vtt);

          const timing = estimated.status === "estimated" ? estimated.transform : undefined;

          const baseSaved = {
            id,
            providerId: match.providerId,
            language: match.language,
            title: match.title,
            hearingImpaired: match.hearingImpaired,
          };

          const added = timing === undefined ? baseSaved : { ...baseSaved, timing };

          const saved = yield* core
            .call(serverFunctions.changeSubtitle, {
              fileId,
              sessionId,
              titleId: target.titleId,
              episodeId: target.episodeId,
              change: added,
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
        },
        Effect.scoped,
        downloads.withPermits(1),
      ),
    );
    yield* commandRoute(
      "subtitles.setTiming",
      Effect.fn("Subtitles.setTiming")(function* (
        { fileId, id, offsetMs, rateScale, reset, auto },
        { sessionId },
      ) {
        if (sessionId === undefined) return yield* signedIn();

        const hasManual = offsetMs !== undefined || rateScale !== undefined;

        if (reset === true && (auto === true || hasManual)) {
          return yield* new InvalidArgs({
            message: "Cannot combine reset with auto, offsetMs, or rateScale.",
          });
        }

        if (auto === true && hasManual) {
          return yield* new InvalidArgs({
            message: "Cannot combine auto with offsetMs or rateScale.",
          });
        }

        if (reset !== true && auto !== true && !hasManual) {
          return yield* new InvalidArgs({
            message: "Provide offsetMs, rateScale, reset: true, or auto: true.",
          });
        }

        const target = yield* core.call(serverFunctions.subtitleTarget, {
          sessionId,
          fileId,
          edit: true,
        });

        const existing = target.tracks.find((t) => t.id === id);

        if (existing === undefined) {
          return yield* new NotFound({ message: "No such downloaded subtitle." });
        }

        let nextTiming: TimingTransform | null = null;

        if (reset === true) {
          nextTiming = null;
        } else if (auto === true) {
          const checked = yield* resolveChecked(fileId).pipe(
            Effect.mapError((error) =>
              Predicate.isTagged(error, "MediaFileNotFound")
                ? new NotFound({ message: "No such file." })
                : new Internal({ message: "Could not read media file for timing estimation." }),
            ),
          );

          const rawVtt = yield* fs
            .readFileString(join(dir, id + ".vtt"))
            .pipe(Effect.mapError(() => new NotFound({ message: "Subtitle file is missing." })));

          const outcome = yield* estimateFor(checked, rawVtt);

          if (outcome.status === "low-confidence") return existing;

          nextTiming = outcome.status === "estimated" ? outcome.transform : null;
        } else {
          const manual: TimingTransform =
            rateScale === undefined
              ? { offsetMs: offsetMs ?? 0, source: "manual" }
              : { offsetMs: offsetMs ?? 0, rateScale, source: "manual" };

          nextTiming = isIdentityTimingTransform(manual) ? null : manual;
        }

        const saved = yield* core.call(serverFunctions.changeSubtitle, {
          fileId,
          sessionId,
          titleId: target.titleId,
          episodeId: target.episodeId,
          change: { id, timing: nextTiming },
        });

        if (saved === null) return yield* storageFailure();

        yield* resolver.invalidate?.(fileId) ?? Effect.void;

        return saved;
      }),
    );
    yield* commandRoute(
      "subtitles.remove",
      Effect.fn("Subtitles.remove")(function* ({ fileId, id }, { sessionId }) {
        if (sessionId === undefined) return yield* signedIn();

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
