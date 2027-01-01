/**
 * The `music.lyrics` job on the core's worker protocol (ADR 0012): one LRCLIB lookup of one song.
 * It asks LRCLIB through the paced client, optionally refines or promotes plain lyrics to
 * word-timed karaoke lyrics via `AlignmentProvider` when configured, and sends what the try
 * learned to `music/lyricLookups:settle`, which stores the answer and ends the job in one
 * mutation, so a server stopped before that call leaves the job to run again and one stopped
 * after it never asks LRCLIB for that song again. Before each request it asks the core whether it
 * may (`music/lyricLookups:proceed`), so a lookup claimed before an admin turned lookups off, or
 * before its song was deleted, sends nothing more.
 */
import { Buffer } from "node:buffer";

import { type LrclibLyricSet, LyricBody } from "@lar-media/contracts/models/music";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { LyricsTry } from "@lar-media/contracts/server-functions";
import { Array as Arr, Data, Effect, FileSystem, Option, Path } from "effect";

import * as AlignmentProvider from "../../alignment/provider.ts";
import { alignLyricsToWords } from "../../alignment/word-aligner.ts";
import * as CoreJobs from "../../core/core-jobs.ts";
import { JobFailed, Settled } from "../../core/core-jobs.ts";
import * as CoreSession from "../../core/core-session.ts";
import type * as MediaConfig from "../../media-config.ts";
import * as FileResolver from "../../playback/file-resolver.ts";
import * as TrackSources from "../track-sources.ts";
import { LrclibClient } from "./lrclib-client.ts";
import { LrclibLyrics } from "./lrclib-record.ts";

const answered = (answer: Extract<LyricsTry, { outcome: "answered" }>["answer"]): LyricsTry => ({
  outcome: "answered",
  answer,
});

/** A lookup's answer as the core stores it; a record without lyrics counts as a miss. */
const tryOf = (lyrics: Option.Option<LrclibLyrics>): LyricsTry =>
  Option.match(lyrics, {
    onNone: () => answered({ status: "miss" }),
    onSome: LrclibLyrics.$match({
      Found: ({ recordId, sets }) => answered({ status: "found", recordId, sets }),
      Instrumental: ({ recordId }) => answered({ status: "instrumental", recordId }),
      Empty: () => answered({ status: "miss" }),
    }),
  });

const isWithin = (root: string, candidate: string, separator: string): boolean =>
  candidate === root ||
  candidate.startsWith(root.endsWith(separator) ? root : `${root}${separator}`);

/**
 * Conservative JSON byte budget for aligned LRCLIB sets so the Convex `lrclibLyrics` document
 * (512 KiB limit) never overflows into a `miss` after Convex value-encoding overhead.
 */
const MAX_STORED_BYTES = 420 * 1024;

const CONVEX_ARRAY_MAX = 8192;

const fitsConvexArrays = LyricBody.match({
  Plain: () => true,
  Synced: ({ lines }) =>
    lines.length <= CONVEX_ARRAY_MAX &&
    lines.every((line) => (line.words?.length ?? 0) <= CONVEX_ARRAY_MAX),
});

const fitsStorageBudget = (sets: ReadonlyArray<LrclibLyricSet>): boolean =>
  sets.every((set) => fitsConvexArrays(set.body)) &&
  Buffer.byteLength(JSON.stringify(sets)) <= MAX_STORED_BYTES;

const stripWordTimings = (body: LyricBody): LyricBody =>
  LyricBody.match(body, {
    Plain: () => body,
    Synced: ({ lines }) =>
      LyricBody.cases.Synced.make({
        lines: Arr.map(lines, (line) => ({
          text: line.text,
          startMs: line.startMs,
          endMs: line.endMs,
          words: null,
          voice: line.voice,
        })),
      }),
  });

/**
 * The core ended the lookup before a request: lookups are off, so it went back to the queue with no
 * strike, or its song is gone or retagged (`stale`).
 */
class LookupStopped extends Data.TaggedError("LookupStopped")<{
  readonly saved: "off" | "stale";
}> {}

/** The `music.lyrics` handler, over the server's LRCLIB client and optional word aligner. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const lrclib = yield* LrclibClient;
  const alignment = yield* AlignmentProvider.Service;
  const trackSources = yield* TrackSources.Service;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const context = yield* Effect.context<MediaConfig.Service | FileSystem.FileSystem | Path.Path>();

  const resolveApprovedTrackPath = Effect.fn("LyricsJob.resolveTrackPath")(function* (
    trackId: string,
  ) {
    const resolved = yield* trackSources.resolve(trackId).pipe(Effect.option);

    if (Option.isNone(resolved) || Option.isNone(resolved.value)) {
      return Option.none<string>();
    }

    const track = resolved.value.value;

    const realInsideApproved = yield* FileResolver.realPathInsideApprovedRoots(track.path).pipe(
      Effect.provide(context),
    );

    if (Option.isNone(realInsideApproved)) return Option.none<string>();

    const canonicalRoots = (yield* Effect.forEach(
      track.roots,
      (root) => fs.realPath(root).pipe(Effect.option),
      { concurrency: "unbounded" },
    )).flatMap((root) => (Option.isSome(root) ? [root.value] : []));

    return canonicalRoots.some((root) => isWithin(root, realInsideApproved.value, path.sep))
      ? realInsideApproved
      : Option.none<string>();
  });

  const maybeAlignSets = Effect.fn("LyricsJob.alignSets")(function* (
    trackId: string,
    durationS: number,
    sets: Arr.NonEmptyReadonlyArray<LrclibLyricSet>,
  ): Effect.fn.Return<Arr.NonEmptyReadonlyArray<LrclibLyricSet>> {
    if (!alignment.enabled) return sets;

    const audioPath = yield* resolveApprovedTrackPath(trackId);

    if (Option.isNone(audioPath)) return sets;

    const mainSet = sets.find((set) => set.kind === "main") ?? sets[0];

    const transcription = yield* alignment
      .transcribeWords({
        audioPath: audioPath.value,
        language: mainSet.lang ?? undefined,
        durationSeconds: durationS,
      })
      .pipe(
        Effect.tapError((error) =>
          Effect.logWarning("LyricsJob.alignment_failed", error).pipe(
            Effect.annotateLogs({ trackId }),
          ),
        ),
        Effect.option,
      );

    if (Option.isNone(transcription)) return sets;

    const durationMs = durationS > 0 ? durationS * 1000 : undefined;

    interface EvaluatedSet {
      readonly original: LrclibLyricSet;
      readonly aligned: LrclibLyricSet | null;
    }

    const evaluated = yield* Effect.forEach(sets, (set): Effect.Effect<EvaluatedSet> => {
      if (set.kind !== "main") return Effect.succeed({ original: set, aligned: null });

      const result = alignLyricsToWords(set.body, transcription.value.words, {
        durationMs,
      });

      if (!result.aligned) {
        return Effect.logInfo("LyricsJob.alignment_skipped").pipe(
          Effect.annotateLogs({
            trackId,
            reason: result.reason,
            matchedWordRatio: result.matchedWordRatio,
          }),
          Effect.as<EvaluatedSet>({ original: set, aligned: null }),
        );
      }

      const alignedSet: LrclibLyricSet = {
        kind: set.kind,
        lang: set.lang,
        origin: set.origin,
        body: result.body,
      };

      return Effect.logInfo("LyricsJob.aligned").pipe(
        Effect.annotateLogs({
          trackId,
          matchedWordRatio: result.matchedWordRatio,
          alignedLines: result.alignedLines,
          promotedFromPlain: LyricBody.guards.Plain(set.body),
        }),
        Effect.as<EvaluatedSet>({ original: set, aligned: alignedSet }),
      );
    });

    if (!evaluated.some((entry) => entry.aligned !== null)) return sets;

    const wordSynced = evaluated.map((entry) => entry.aligned ?? entry.original);

    if (Arr.isReadonlyArrayNonEmpty(wordSynced) && fitsStorageBudget(wordSynced)) {
      return wordSynced;
    }

    const lineSynced = evaluated.map((entry) =>
      entry.aligned === null
        ? entry.original
        : {
            kind: entry.aligned.kind,
            lang: entry.aligned.lang,
            origin: entry.aligned.origin,
            body: stripWordTimings(entry.aligned.body),
          },
    );

    if (Arr.isReadonlyArrayNonEmpty(lineSynced) && fitsStorageBudget(lineSynced)) {
      yield* Effect.logInfo("LyricsJob.alignment_downgraded_to_lines").pipe(
        Effect.annotateLogs({
          trackId,
          wordBytes: Buffer.byteLength(JSON.stringify(wordSynced)),
          lineBytes: Buffer.byteLength(JSON.stringify(lineSynced)),
        }),
      );

      return lineSynced;
    }

    yield* Effect.logWarning("LyricsJob.alignment_exceeds_budget").pipe(
      Effect.annotateLogs({
        trackId,
        lineBytes: Buffer.byteLength(JSON.stringify(lineSynced)),
      }),
    );

    return sets;
  });

  const maybeAlignLyrics = (
    trackId: string,
    durationS: number,
    lyrics: Option.Option<LrclibLyrics>,
  ): Effect.Effect<Option.Option<LrclibLyrics>> =>
    Option.match(lyrics, {
      onNone: () => Effect.succeedNone,
      onSome: LrclibLyrics.$match({
        Found: ({ recordId, sets }) =>
          maybeAlignSets(trackId, durationS, sets).pipe(
            Effect.map((alignedSets) =>
              Option.some(LrclibLyrics.Found({ recordId, sets: alignedSets })),
            ),
          ),
        Instrumental: (value) => Effect.succeedSome(value),
        Empty: (value) => Effect.succeedSome(value),
      }),
    });

  return CoreJobs.handler({
    kind: "music.lyrics",
    run: Effect.fn("LyricsJob.run")(function* (job) {
      const proceed = session.call(serverFunctions.musicLyricsProceed, { lease: job.lease }).pipe(
        CoreJobs.retried,
        Effect.flatMap(CoreJobs.held),
        Effect.flatMap(({ next }) =>
          next === "ask" ? Effect.void : Effect.fail(new LookupStopped({ saved: next })),
        ),
      );

      const settle = (result: LyricsTry) =>
        session
          .call(serverFunctions.musicLyricsSettle, { lease: job.lease, result })
          .pipe(CoreJobs.retried, Effect.flatMap(CoreJobs.held));

      return yield* lrclib.lookup(job.payload.query, proceed).pipe(
        Effect.flatMap((lyrics) =>
          maybeAlignLyrics(job.payload.trackId, job.payload.query.durationS, lyrics),
        ),
        Effect.map(tryOf),
        Effect.catchTags({
          LrclibUnavailable: (error) =>
            Effect.logWarning("LyricsJob.lrclib_unavailable", error).pipe(
              Effect.as<LyricsTry>({
                outcome: "unavailable",
                error: error.message,
                pauseMs: Math.ceil(error.pauseMs),
              }),
            ),
          LrclibMalformed: (error) =>
            Effect.logWarning("LyricsJob.lrclib_malformed", error).pipe(
              Effect.as<LyricsTry>({ outcome: "failed", error: error.message }),
            ),
          LrclibBadRequest: (error) =>
            Effect.logWarning("LyricsJob.lrclib_bad_request", error).pipe(
              Effect.andThen(Effect.fail(new JobFailed({ message: error.message, retry: false }))),
            ),
        }),
        Effect.flatMap(settle),
        Effect.map(({ saved }) => new Settled({ outcome: saved })),
        // `proceed` already ended the job in the core, so nothing is left to settle.
        Effect.catchTag("LookupStopped", ({ saved }) =>
          Effect.logInfo("LyricsJob.stopped", { saved }).pipe(
            Effect.as(new Settled({ outcome: saved })),
          ),
        ),
      );
    }),
  });
});
