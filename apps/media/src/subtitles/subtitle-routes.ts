import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Internal, NotFound, Unauthenticated } from "@lar-media/contracts/errors";
import type { MediaFileId } from "@lar-media/contracts/ids";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Effect, FileSystem, Layer, Option, type Path, Semaphore } from "effect";
import * as CoreSession from "../core/core-session.ts";
import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import { resolveInsideRoots } from "../playback/file-resolver.ts";
import { commandRoute } from "../http/command-routes.ts";
import { movieHash } from "./movie-hash.ts";
import * as OpenSubtitles from "./opensubtitles.ts";

const storageFailure = () =>
  new Internal({ message: "Could not store subtitles in the server data folder." });

const signedIn = () => new Unauthenticated({ message: "Sign in again." });

/** Only explicit editor searches and downloads can contact OpenSubtitles. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const core = yield* CoreSession.Service;
    const config = yield* MediaConfig.Service;
    const fs = yield* FileSystem.FileSystem;
    const tools = yield* MediaTools.Service;
    const resolver = yield* FileResolver.Service;
    const downloads = yield* Semaphore.make(1);
    const dir = join(config.dataDir, "downloaded-subtitles");

    const key = Effect.fromOption(config.openSubtitlesKey).pipe(
      Effect.mapError(() => new Internal({ message: "OpenSubtitles is disabled on this server." })),
    );

    const services = yield* Effect.context<
      FileResolver.Service | MediaConfig.Service | FileSystem.FileSystem | Path.Path
    >();

    /** The file's hash, unless its folder is offline or slow: a search works without one. */
    const hashOf = (fileId: MediaFileId) =>
      resolveInsideRoots(fileId, { sidecars: false }).pipe(
        Effect.flatMap(({ path }) => movieHash(path)),
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.provide(services),
      );

    const erase = (id: string) =>
      fs.remove(join(dir, id + ".vtt"), { force: true }).pipe(Effect.mapError(storageFailure));

    yield* commandRoute(
      "subtitles.search",
      Effect.fn("Subtitles.search")(function* ({ fileId, language }, { sessionId }) {
        if (sessionId === undefined) return yield* signedIn();

        const target = yield* core.call(serverFunctions.subtitleTarget, {
          sessionId,
          fileId,
          edit: true,
        });

        return yield* OpenSubtitles.search(yield* key, target, yield* hashOf(fileId), language);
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

          const matches = yield* OpenSubtitles.search(
            credential,
            target,
            yield* hashOf(fileId),
            language,
          );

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

          const saved = yield* core
            .call(serverFunctions.changeSubtitle, {
              fileId,
              sessionId,
              titleId: target.titleId,
              episodeId: target.episodeId,
              change: { ...match, id },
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

    const time = Effect.fnUntraced(function* (
      fileId: MediaFileId,
      trackId: string,
      to: "check" | "synced" | "original",
      sessionId: string | undefined,
    ) {
      if (sessionId === undefined) return yield* signedIn();

      yield* core.call(serverFunctions.timeSubtitle, { sessionId, fileId, trackId, to });
      yield* resolver.invalidate?.(fileId) ?? Effect.void;

      return { ok: true } as const;
    });

    yield* commandRoute(
      "subtitles.sync",
      Effect.fn("Subtitles.sync")(({ fileId, id }, { sessionId }) =>
        time(fileId, id, "check", sessionId),
      ),
    );
    yield* commandRoute(
      "subtitles.timing",
      Effect.fn("Subtitles.timing")(({ fileId, id, timing }, { sessionId }) =>
        time(fileId, id, timing, sessionId),
      ),
    );
  }),
);
