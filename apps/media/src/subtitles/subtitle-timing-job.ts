/**
 * The `movies.subtitles` job on the core's worker protocol (ADR 0012): finds where one subtitle
 * file belongs in the video it is kept with (ADR 0032). It compares the file first with the text
 * tracks inside the video, which are timed for it in whatever language they are, and then with the
 * video's audio. It writes no file: the core keeps the timing it found, and the original stays.
 */
import { serverFunctions } from "@lar-media/contracts/server-functions";
import { MAX_TIMING_OFFSET_MS, retimed, timingPieceAt } from "@lar-media/contracts/timing";
import type { TimingMap } from "@lar-media/contracts/timing";
import { Duration, Effect, type FileSystem, type Path } from "effect";

import * as CoreJobs from "../core/core-jobs.ts";
import { JobFailed } from "../core/core-jobs.ts";
import * as CoreSession from "../core/core-session.ts";
import type * as MediaConfig from "../media-config.ts";
import type * as MediaTools from "../media/media-tools.ts";
import * as FileResolver from "../playback/file-resolver.ts";
import { resolveInsideRoots } from "../playback/file-resolver.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { readBitmapLines } from "../sync/bitmap-reference.ts";
import { dialogueOf } from "../sync/subtitle-text.ts";
import {
  Fit,
  fitShortReference,
  fitSubtitles,
  MAX_FIT_LINES,
  MIN_FIT_LINES,
} from "../sync/timing-fit.ts";
import type { Line } from "../sync/timing-fit.ts";
import { activityOfLines, pickPrimaryAudioIndex, readActivity } from "../sync/vocal-activity.ts";
import { onDisk } from "../trickplay/trickplay-job.ts";
import { sourceOf } from "./applied-timing.ts";
import * as SubtitleTracks from "./subtitle-tracks.ts";

/** A subtitle this close everywhere is left as it is: nobody sees the difference. */
const UNSEEN_MS = 250;

/** Each track read out of a video reads the whole file once. */
const MAX_REFERENCES = 2;

const TIMEOUT = Duration.hours(1);

const CHANGED = "The file changed or left the library";

const failed = (message: string) => (error: Error) =>
  Effect.logWarning("SubtitleTimingJob.failed", error).pipe(
    Effect.andThen(Effect.fail(new JobFailed({ message, retry: true }))),
  );

/**
 * Embedded subtitle tracks inside `file` that carry its dialogue (non-forced text first, then
 * non-forced bitmap such as Blu-ray PGS or DVD VobSub), capped at `MAX_REFERENCES`.
 */
const referencesOf = (file: CheckedMediaFile) =>
  file.probe.subtitles
    .filter(({ forced }) => !forced)
    .toSorted(
      (a, b) =>
        Number(a.kind === "bitmap") - Number(b.kind === "bitmap") ||
        Number(b.default) - Number(a.default),
    )
    .slice(0, MAX_REFERENCES);

const movesNothing = (map: TimingMap, lines: ReadonlyArray<Line>): boolean =>
  lines.every(
    ({ startMs }) => Math.abs(retimed(timingPieceAt(map, startMs), startMs) - startMs) <= UNSEEN_MS,
  );

/** The `movies.subtitles` handler. */
export const handler = Effect.gen(function* () {
  const session = yield* CoreSession.Service;
  const resolver = yield* FileResolver.Service;
  const converter = yield* SubtitleTracks.Service;

  const context = yield* Effect.context<
    | MediaConfig.Service
    | FileResolver.Service
    | MediaTools.Service
    | FileSystem.FileSystem
    | Path.Path
  >();

  /** The fit of `lines` to an embedded text or bitmap track inside the video, if one proves any. */
  const fitToTracks = Effect.fnUntraced(function* (
    file: CheckedMediaFile,
    lines: ReadonlyArray<Line>,
  ) {
    for (const track of referencesOf(file)) {
      const spoken =
        track.kind === "bitmap"
          ? yield* readBitmapLines(file, track.index, track.codec)
          : yield* converter.original(file, `e${String(track.index)}`).pipe(
              Effect.map(dialogueOf),
              Effect.catch((error) =>
                Effect.logWarning("SubtitleTimingJob.track_unread", error).pipe(
                  Effect.as<ReadonlyArray<Line>>([]),
                ),
              ),
            );

      if (spoken.length === 0) continue;

      const endMs = spoken.reduce((end, line) => Math.max(end, line.endMs), 0);

      const fit =
        spoken.length >= MIN_FIT_LINES && lines.length >= MIN_FIT_LINES
          ? yield* fitSubtitles(activityOfLines(spoken, endMs + MAX_TIMING_OFFSET_MS), lines)
          : fitShortReference(spoken, lines);

      if (Fit.$is("Fitted")(fit)) return { evidence: "track" as const, map: fit.map };
    }

    return undefined;
  });

  const fitToAudio = Effect.fnUntraced(function* (
    file: CheckedMediaFile,
    lines: ReadonlyArray<Line>,
  ) {
    if (lines.length < MIN_FIT_LINES || lines.length > MAX_FIT_LINES) return undefined;

    const audioIndex = pickPrimaryAudioIndex(file.probe.audio);

    if (audioIndex === undefined) return undefined;

    const activity = yield* readActivity(file.path, {
      audioStreamIndex: audioIndex,
      startSeconds: file.probe.startSeconds,
    }).pipe(Effect.catchTag("ActivityUnavailable", failed("The file's audio could not be read")));

    const fit = yield* fitSubtitles(activity, lines);

    return Fit.$is("Fitted")(fit) ? { evidence: "audio" as const, map: fit.map } : undefined;
  });

  return CoreJobs.handler({
    kind: "movies.subtitles",
    run: Effect.fn("SubtitleTimingJob.run")(
      function* ({ lease, payload }, report) {
        const { fileId, trackId, revision } = payload;

        // The resolver may still hold the file as it was before the subtitle was added.
        yield* resolver.invalidate?.(fileId) ?? Effect.void;

        const file = yield* resolveInsideRoots(fileId, { sidecars: true }).pipe(
          Effect.catchTags({
            MediaFileNotFound: () => Effect.fail(new JobFailed({ message: CHANGED, retry: false })),
            FileResolverUnavailable: failed("The catalog did not answer"),
          }),
        );

        const unchanged = onDisk(file.path).pipe(
          Effect.map(
            ({ sizeBytes, modifiedAt }) =>
              `${String(sizeBytes)}:${String(Math.trunc(modifiedAt))}` === revision,
          ),
        );

        const sidecar = file.subtitles.find(
          (candidate) => SubtitleTracks.sidecarId(candidate) === trackId,
        );

        if (sidecar === undefined || !(yield* unchanged)) return CHANGED;

        const unreadable = failed("The subtitle could not be read");
        const source = yield* sourceOf(sidecar.readPath).pipe(Effect.catch(unreadable));

        yield* report({ done: 0, total: null, message: "Listening for dialogue" });

        const lines = dialogueOf(
          yield* converter.original(file, trackId).pipe(Effect.catch(unreadable)),
        );

        const found = (yield* fitToTracks(file, lines)) ?? (yield* fitToAudio(file, lines));

        if (!(yield* unchanged)) return CHANGED;

        const fits = found !== undefined && movesNothing(found.map, lines);

        const saved = yield* session
          .call(serverFunctions.recordSubtitleTiming, {
            lease,
            result: {
              source,
              outcome: found === undefined ? "unproven" : fits ? "fits" : "moved",
              evidence: found?.evidence ?? null,
              map: fits ? [] : (found?.map ?? []),
            },
          })
          .pipe(CoreJobs.retried, Effect.flatMap(CoreJobs.held));

        yield* resolver.invalidate?.(fileId) ?? Effect.void;

        if (saved === "stale") return CHANGED;

        if (found === undefined) return "No timing could be proven, so the original one stays";

        return fits ? "The subtitle fits already" : "The subtitle is in sync";
      },
      Effect.timeoutOrElse({
        duration: TIMEOUT,
        orElse: () =>
          Effect.fail(new JobFailed({ message: "Reading the file took too long", retry: false })),
      }),
      Effect.provide(context),
    ),
  });
});
