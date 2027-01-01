import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { Internal, NotFound, Unauthenticated } from "@lar-media/contracts/errors";
import type { MediaFileId } from "@lar-media/contracts/ids";
import { parseLang } from "@lar-media/contracts/models/music";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { Effect, FileSystem, Layer, Option, type Path, Semaphore } from "effect";

import * as AlignmentProvider from "../alignment/provider.ts";
import { alignCuesToIntervals, extractReferenceIntervals } from "../alignment/reference-align.ts";
import { parseWebVtt, serializeWebVtt } from "../alignment/webvtt.ts";
import { alignCuesToWords } from "../alignment/word-aligner.ts";
import * as CoreSession from "../core/core-session.ts";
import * as DiskCache from "../disk-cache.ts";
import { commandRoute } from "../http/command-routes.ts";
import * as MediaConfig from "../media-config.ts";
import * as MediaTools from "../media/media-tools.ts";
import { modifiedAtMs } from "../platform/file-info.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import { computeMovieHash } from "./moviehash.ts";
import * as OpenSubtitles from "./opensubtitles.ts";
import { SUBTITLE_CACHE_NAMESPACE, sidecarCacheKey } from "./subtitle-tracks.ts";

const storageFailure = () =>
  new Internal({ message: "Could not store subtitles in the server data folder." });

const signedIn = () => new Unauthenticated({ message: "Sign in again." });

const primaryLang = (tag: string | null | undefined): string | null => {
  if (tag === null || tag === undefined) return null;
  const parsed = parseLang(tag);

  if (parsed === null) return null;

  return (parsed.split("-")[0] ?? parsed).toLowerCase();
};

const languagesCompatible = (
  audioLang: string | null | undefined,
  subtitleLang: string,
): boolean => {
  const audioPrimary = primaryLang(audioLang);
  const subPrimary = primaryLang(subtitleLang);

  // When either track lacks a parseable language tag, allow word alignment to attempt matching;
  // the matchedWordRatio gate rejects mismatched-language audio safely.
  if (audioPrimary === null || subPrimary === null) return true;

  return audioPrimary === subPrimary;
};

const pickAudioStream = (
  file: FileResolver.CheckedMediaFile,
  subtitleLang: string,
): FileResolver.CheckedMediaFile["probe"]["audio"][number] | undefined => {
  const subPrimary = primaryLang(subtitleLang);

  if (subPrimary !== null) {
    const langMatch = file.probe.audio.find(
      (stream) => primaryLang(stream.language) === subPrimary,
    );

    if (langMatch !== undefined) return langMatch;
  }

  return file.probe.audio.find((stream) => stream.default) ?? file.probe.audio[0];
};

interface SubtitleAlignOutcome {
  readonly vtt: string;
  readonly method: "word-alignment" | "reference-track" | "unchanged";
  readonly matchedWordRatio: number | null;
  readonly offsetMs: number | null;
  readonly alignedCues: number;
  readonly totalCues: number;
}

/** Optional overrides for wiring `SubtitleRoutes` against a local test OpenSubtitles server. */
export interface SubtitleRoutesOptions {
  readonly openSubtitlesBaseUrl?: string;
}

/** Only explicit editor searches, downloads, and alignments can contact providers. */
export const layerWith = (options: SubtitleRoutesOptions = {}) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const core = yield* CoreSession.Service;
      const config = yield* MediaConfig.Service;
      const fs = yield* FileSystem.FileSystem;
      const tools = yield* MediaTools.Service;
      const resolver = yield* FileResolver.Service;
      const alignment = yield* AlignmentProvider.Service;
      const cache = yield* DiskCache.Service;

      const context = yield* Effect.context<
        | FileResolver.Service
        | MediaConfig.Service
        | FileSystem.FileSystem
        | Path.Path
        | MediaTools.Service
      >();

      // Strictly acyclic lock order: downloads -> alignWork, downloads -> fileWrites.
      // alignWork and fileWrites are never nested.
      const downloads = yield* Semaphore.make(1);
      const alignWork = yield* Semaphore.make(2);
      const fileWrites = yield* Semaphore.make(1);
      const dir = join(config.dataDir, "downloaded-subtitles");

      const key = Effect.fromOption(config.openSubtitlesKey).pipe(
        Effect.mapError(
          () => new Internal({ message: "OpenSubtitles is disabled on this server." }),
        ),
      );

      const vttFile = (id: string) => join(dir, `${id}.vtt`);
      const rawVttFile = (id: string) => join(dir, `${id}.raw.vtt`);

      const invalidateDiskCache = (id: string) =>
        Effect.gen(function* () {
          const targetPath = vttFile(id);
          const info = yield* fs.stat(targetPath).pipe(Effect.option);

          if (Option.isSome(info)) {
            yield* cache.remove(
              SUBTITLE_CACHE_NAMESPACE,
              sidecarCacheKey(targetPath, info.value.size, modifiedAtMs(info.value)),
            );
          }
        });

      const writeAtomic = Effect.fnUntraced(function* (targetPath: string, content: string) {
        yield* fs.makeDirectory(dir, { recursive: true });
        const temporary = `${targetPath}.${randomUUID()}.tmp`;

        yield* fs
          .writeFileString(temporary, content)
          .pipe(Effect.tapError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)));

        yield* fs
          .rename(temporary, targetPath)
          .pipe(Effect.tapError(() => fs.remove(temporary, { force: true }).pipe(Effect.ignore)));
      }, Effect.mapError(storageFailure));

      const erase = (id: string) =>
        invalidateDiskCache(id).pipe(
          Effect.andThen(
            Effect.all(
              [fs.remove(vttFile(id), { force: true }), fs.remove(rawVttFile(id), { force: true })],
              { discard: true },
            ),
          ),
          Effect.mapError(storageFailure),
        );

      const resolveFileSoft = (fileId: MediaFileId) =>
        FileResolver.resolveInsideRoots(fileId, { sidecars: false }).pipe(
          Effect.provide(context),
          Effect.option,
        );

      const hashForFile = (fileId: MediaFileId) =>
        resolveFileSoft(fileId).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.succeed(Option.none<string>()),
              onSome: (file) => computeMovieHash(file.path).pipe(Effect.provide(context)),
            }),
          ),
        );

      const alignSubtitleVtt = Effect.fn("Subtitles.alignVtt")(function* (
        fileId: MediaFileId,
        rawVtt: string,
        subtitleLang: string,
      ): Effect.fn.Return<SubtitleAlignOutcome> {
        const doc = parseWebVtt(rawVtt);
        const totalCues = doc.cues.length;

        const unchanged: SubtitleAlignOutcome = {
          vtt: rawVtt,
          method: "unchanged",
          matchedWordRatio: null,
          offsetMs: null,
          alignedCues: 0,
          totalCues,
        };

        if (totalCues === 0) return unchanged;

        const resolved = yield* resolveFileSoft(fileId);

        if (Option.isNone(resolved)) return unchanged;

        const file = resolved.value;

        // 1. Word-level forced alignment when configured and audio language matches the subtitle.
        if (alignment.enabled) {
          const audioStream = pickAudioStream(file, subtitleLang);

          if (languagesCompatible(audioStream?.language, subtitleLang)) {
            const transcription = yield* alignment
              .transcribeWords({
                audioPath: file.path,
                audioStreamIndex: audioStream?.index,
                language: subtitleLang,
                durationSeconds: file.probe.durationSeconds,
              })
              .pipe(
                Effect.tapError((error) =>
                  Effect.logWarning("Subtitles.word_alignment_failed", error).pipe(
                    Effect.annotateLogs({ fileId }),
                  ),
                ),
                Effect.option,
              );

            if (Option.isSome(transcription)) {
              const wordAligned = alignCuesToWords(doc.cues, transcription.value.words);

              if (wordAligned.aligned) {
                return {
                  vtt: serializeWebVtt({ preamble: doc.preamble, cues: wordAligned.cues }),
                  method: "word-alignment",
                  matchedWordRatio: wordAligned.matchedWordRatio,
                  offsetMs: wordAligned.medianOffsetMs,
                  alignedCues: wordAligned.alignedCues,
                  totalCues,
                };
              }

              yield* Effect.logInfo("Subtitles.word_alignment_skipped").pipe(
                Effect.annotateLogs({
                  fileId,
                  reason: wordAligned.reason,
                  matchedWordRatio: wordAligned.matchedWordRatio,
                }),
              );
            }
          }
        }

        // 2. Reference-track interval alignment fallback against any embedded subtitle stream.
        const referenceIntervals = yield* extractReferenceIntervals(file).pipe(
          Effect.provide(context),
        );

        if (Option.isSome(referenceIntervals)) {
          const refAligned = alignCuesToIntervals(doc.cues, referenceIntervals.value);

          if (refAligned.aligned) {
            return {
              vtt: serializeWebVtt({ preamble: doc.preamble, cues: refAligned.cues }),
              method: "reference-track",
              matchedWordRatio: null,
              offsetMs: refAligned.offsetMs,
              alignedCues: refAligned.cues.length,
              totalCues,
            };
          }
        }

        return unchanged;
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

          const moviehash = yield* hashForFile(fileId);

          return yield* OpenSubtitles.search(yield* key, target, {
            language,
            moviehash: Option.getOrUndefined(moviehash),
            baseUrl: options.openSubtitlesBaseUrl,
          });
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
            const moviehash = yield* hashForFile(fileId);

            const matches = yield* OpenSubtitles.search(credential, target, {
              language,
              moviehash: Option.getOrUndefined(moviehash),
              baseUrl: options.openSubtitlesBaseUrl,
            });

            const match = matches.find((t) => t.providerId === providerId);

            if (match === undefined)
              return yield* new NotFound({
                message: "This subtitle is no longer listed for this file. Search again.",
              });

            const text = yield* OpenSubtitles.download(
              credential,
              providerId,
              options.openSubtitlesBaseUrl,
            );

            const id = `d${randomUUID().replaceAll("-", "")}`;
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

            // Exact OpenSubtitles moviehash matches already belong to this release cut, so skip
            // heavy download-time alignment while still storing `.raw.vtt` for on-demand align.
            const finalVtt =
              match.moviehashMatch === true
                ? rawVtt
                : (yield* alignWork.withPermits(1)(
                    alignSubtitleVtt(fileId, rawVtt, match.language),
                  )).vtt;

            return yield* fileWrites.withPermits(1)(
              Effect.gen(function* () {
                yield* writeAtomic(rawVttFile(id), rawVtt);

                yield* writeAtomic(vttFile(id), finalVtt).pipe(Effect.tapError(() => erase(id)));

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
        "subtitles.align",
        Effect.fn("Subtitles.align")(function* ({ fileId, id, mode }, { sessionId }) {
          if (sessionId === undefined) return yield* signedIn();

          const ensureTrackExists = () =>
            core
              .call(serverFunctions.subtitleTarget, {
                sessionId,
                fileId,
                edit: true,
              })
              .pipe(
                Effect.flatMap((target) => {
                  const found = target.tracks.find((t) => t.id === id);

                  return found === undefined
                    ? Effect.fail(new NotFound({ message: "No such downloaded subtitle." }))
                    : Effect.succeed(found);
                }),
              );

          const loadRawVtt = () =>
            fs.readFileString(rawVttFile(id)).pipe(
              Effect.option,
              Effect.flatMap(
                Option.match({
                  onSome: Effect.succeed,
                  onNone: () =>
                    fs.readFileString(vttFile(id)).pipe(
                      Effect.mapError(() => new NotFound({ message: "Subtitle file is missing." })),
                      Effect.tap((current) => writeAtomic(rawVttFile(id), current)),
                    ),
                }),
              ),
            );

          if (mode === "reset") {
            return yield* fileWrites.withPermits(1)(
              Effect.gen(function* () {
                yield* ensureTrackExists();
                const rawVtt = yield* loadRawVtt();
                yield* invalidateDiskCache(id);
                yield* writeAtomic(vttFile(id), rawVtt);
                yield* resolver.invalidate?.(fileId) ?? Effect.void;

                return {
                  id,
                  method: "reset" as const,
                  matchedWordRatio: null,
                  offsetMs: 0,
                  alignedCues: 0,
                  totalCues: parseWebVtt(rawVtt).cues.length,
                };
              }),
            );
          }

          const { track, rawVtt } = yield* fileWrites.withPermits(1)(
            Effect.gen(function* () {
              const found = yield* ensureTrackExists();
              const loaded = yield* loadRawVtt();

              return { track: found, rawVtt: loaded };
            }),
          );

          const outcome = yield* alignWork.withPermits(1)(
            alignSubtitleVtt(fileId, rawVtt, track.language),
          );

          return yield* fileWrites.withPermits(1)(
            Effect.gen(function* () {
              // Re-verify the track still exists before committing the aligned VTT to disk.
              yield* ensureTrackExists();
              yield* invalidateDiskCache(id);
              yield* writeAtomic(vttFile(id), outcome.vtt);
              yield* resolver.invalidate?.(fileId) ?? Effect.void;

              return {
                id,
                method: outcome.method,
                matchedWordRatio: outcome.matchedWordRatio,
                offsetMs: outcome.offsetMs,
                alignedCues: outcome.alignedCues,
                totalCues: outcome.totalCues,
              };
            }),
          );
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
        }, fileWrites.withPermits(1)),
      );
    }),
  );

/** Production subtitle command routes over OpenSubtitles and local alignment. */
export const layer = layerWith();
