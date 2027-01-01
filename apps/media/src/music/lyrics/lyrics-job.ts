/**
 * The `music.lyrics` job on the core's worker protocol (ADR 0012): one LRCLIB lookup of one song.
 * It asks LRCLIB through the paced client, aligns synced LRCLIB lyrics to the local track's
 * vocal-band activity when the audio file is reachable, and sends what the try learned to
 * `music/lyricLookups:settle`, which stores the answer and ends the job in one mutation, so a
 * server stopped before that call leaves the job to run again and one stopped after it never asks
 * LRCLIB for that song again. Before each request it asks the core whether it may
 * (`music/lyricLookups:proceed`), so a lookup claimed before an admin turned lookups off, or
 * before its song was deleted, sends nothing more.
 */
import { LyricBody } from "@lar-media/contracts/models/music";
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { LyricsTry } from "@lar-media/contracts/server-functions";
import { Data, Effect, FileSystem, Option, Path } from "effect";

import * as CoreJobs from "../../core/core-jobs.ts";
import { JobFailed, Settled } from "../../core/core-jobs.ts";
import * as CoreSession from "../../core/core-session.ts";
import * as MediaConfig from "../../media-config.ts";
import * as MediaTools from "../../media/media-tools.ts";
import { realPathInsideApprovedRoots } from "../../playback/file-resolver.ts";
import * as Files from "../music-files.ts";
import * as TrackSources from "../track-sources.ts";
import { LrclibClient } from "./lrclib-client.ts";
import { LrclibLyrics } from "./lrclib-record.ts";
import { syncLrclibSets } from "./lyrics-sync.ts";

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

/**
 * The core ended the lookup before a request: lookups are off, so it went back to the queue with no
 * strike, or its song is gone or retagged (`stale`).
 */
class LookupStopped extends Data.TaggedError("LookupStopped")<{
  readonly saved: "off" | "stale";
}> {}

/** The `music.lyrics` handler, over the server's LRCLIB client. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const lrclib = yield* LrclibClient;
  const sources = yield* Effect.serviceOption(TrackSources.Service);
  const tools = yield* Effect.serviceOption(MediaTools.Service);
  const config = yield* Effect.serviceOption(MediaConfig.Service);
  const fs = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathService = yield* Effect.serviceOption(Path.Path);

  const resolveAudioPath = (trackId: string): Effect.Effect<Option.Option<string>> => {
    if (
      Option.isNone(sources) ||
      Option.isNone(config) ||
      Option.isNone(fs) ||
      Option.isNone(pathService)
    ) {
      return Effect.succeedNone;
    }

    const trackSources = sources.value;
    const mediaConfig = config.value;
    const fileSystem = fs.value;
    const path = pathService.value;

    return Effect.gen(function* () {
      const resolved = yield* trackSources
        .resolve(trackId)
        .pipe(Effect.catchTag("TrackSourcesUnavailable", () => Effect.succeedNone));

      if (Option.isNone(resolved)) return Option.none<string>();

      const { path: trackPath, roots } = resolved.value;
      const root = roots.find((folder) => Files.isInsideFolder(trackPath, folder));

      if (root === undefined) return Option.none<string>();

      const inside = yield* Files.resolveWithin(root, trackPath).pipe(
        Effect.catchTag("FileError", () => Effect.succeedNone),
      );

      if (Option.isNone(inside)) return inside;

      return yield* realPathInsideApprovedRoots(inside.value);
    }).pipe(
      Effect.provideService(MediaConfig.Service, mediaConfig),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  };

  const alignIfSynced = (
    trackId: string,
    lyrics: Option.Option<LrclibLyrics>,
  ): Effect.Effect<Option.Option<LrclibLyrics>> => {
    if (Option.isNone(lyrics) || Option.isNone(tools)) return Effect.succeed(lyrics);

    const mediaTools = tools.value;

    return LrclibLyrics.$match(lyrics.value, {
      Instrumental: () => Effect.succeed(lyrics),
      Empty: () => Effect.succeed(lyrics),
      Found: ({ recordId, sets }) => {
        if (!sets.some((set) => LyricBody.guards.Synced(set.body))) return Effect.succeed(lyrics);

        return Effect.gen(function* () {
          const audioPath = yield* resolveAudioPath(trackId);

          if (Option.isNone(audioPath)) return lyrics;

          const outcome = yield* syncLrclibSets(audioPath.value, sets).pipe(
            Effect.provideService(MediaTools.Service, mediaTools),
          );

          if (outcome.alignment.status === "aligned") {
            yield* Effect.logInfo("LyricsJob.synced", {
              trackId,
              offsetMs: outcome.alignment.offsetMs,
              confidence: outcome.alignment.confidence,
              baselineScore: outcome.alignment.baselineScore,
              alignedScore: outcome.alignment.alignedScore,
            });
          }

          return Option.some(LrclibLyrics.Found({ recordId, sets: outcome.sets }));
        });
      },
    });
  };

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
        Effect.flatMap((lyrics) => alignIfSynced(job.payload.trackId, lyrics)),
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
