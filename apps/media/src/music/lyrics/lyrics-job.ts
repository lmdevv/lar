/**
 * The `music.lyrics` job on the core's worker protocol (ADR 0012): one LRCLIB lookup of one song.
 * It asks LRCLIB through the paced client, compares timed lyrics with the song's audio
 * (`heard-shift.ts`), and sends what the try learned to `music/lyricLookups:settle`, which stores
 * the answer and ends the job in one mutation, so a server stopped before that call leaves the job
 * to run again and one stopped after it never asks LRCLIB for that song again. Before each request
 * it asks the core whether it may (`music/lyricLookups:proceed`), so a lookup claimed before an
 * admin turned lookups off, or before its song was deleted, sends nothing more.
 */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import type { LyricsTry } from "@lar-media/contracts/server-functions";
import { Data, Effect, Option } from "effect";
import type { FileSystem, Path } from "effect";

import * as CoreJobs from "../../core/core-jobs.ts";
import { JobFailed, Settled } from "../../core/core-jobs.ts";
import * as CoreSession from "../../core/core-session.ts";
import type * as MediaConfig from "../../media-config.ts";
import type * as MediaTools from "../../media/media-tools.ts";
import type * as TrackSources from "../track-sources.ts";
import { heardShift } from "./heard-shift.ts";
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

  const context = yield* Effect.context<
    | MediaConfig.Service
    | MediaTools.Service
    | TrackSources.Service
    | FileSystem.FileSystem
    | Path.Path
  >();

  /** The try with how far the song's audio puts the lyrics it found, where the song was read. */
  const compared = Effect.fnUntraced(function* (trackId: string, found: LyricsTry) {
    if (found.outcome !== "answered" || found.answer.status !== "found") return found;

    const { answer } = found;
    const shift = yield* heardShift(trackId, answer.sets);

    return Option.match(shift, {
      onNone: () => found,
      onSome: (audioShiftMs) => answered({ ...answer, audioShiftMs }),
    });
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
        Effect.map(tryOf),
        Effect.flatMap((found) => compared(job.payload.trackId, found)),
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
    }, Effect.provide(context)),
  });
});
