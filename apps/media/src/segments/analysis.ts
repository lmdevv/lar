import { detectedSegment, type MediaSegment, resolveSegments } from "@lar-media/contracts/segments";
import type { SegmentInput } from "@lar-media/contracts/server-functions";
import { Effect, FileSystem, Option } from "effect";

import { JobFailed } from "../core/core-jobs.ts";
import { modifiedAtMs } from "../platform/file-info.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { type Fingerprint, fingerprint, matchSeason } from "./audio.ts";
import { loadFingerprints, storeFingerprints } from "./cache.ts";
import type { Cue } from "./subtitles-cues.ts";
import { applySubtitleTracks, readSubtitleTracks } from "./subtitles.ts";
import { detectVisual } from "./visual.ts";

const stale = () =>
  new JobFailed({ message: "The file changed during segment analysis", retry: true });

/** File-local evidence extracted without touching sibling episodes in Convex. */
export interface ExtractedSignals {
  readonly audio: { readonly intro?: Fingerprint; readonly credits?: Fingerprint } | undefined;
  readonly visual: ReadonlyArray<MediaSegment>;
  readonly subtitleTracks: ReadonlyArray<ReadonlyArray<Cue>>;
}

const extractAudio = Effect.fn("Segments.extractAudio")(function* (
  file: CheckedMediaFile,
  target: SegmentInput,
) {
  if (!target.episode || file.probe.audio.length === 0) return undefined;

  const cached = yield* loadFingerprints([target]).pipe(
    Effect.catchTag("JobFailed", (error) =>
      Effect.logWarning(error.message).pipe(Effect.as(undefined)),
    ),
  );

  if (cached === undefined) return undefined;

  const samples: { intro?: Fingerprint; credits?: Fingerprint } = Object.assign(
    {},
    cached.get(target.fileId),
  );

  let changed = false;

  // Read head and tail windows sequentially so spinning drives keep sequential I/O per file.
  for (const kind of ["intro", "credits"] as const) {
    if (samples[kind] !== undefined) continue;

    const window = yield* fingerprint(file.path, target.durationMs, kind).pipe(Effect.option);

    if (Option.isSome(window)) {
      samples[kind] = window.value;
      changed = true;
    }
  }

  if (changed) {
    // The worker also checks the cut before publication. Protect the cache itself from a
    // replacement between opening the first window and closing the second.
    const fs = yield* FileSystem.FileSystem;
    const info = yield* fs.stat(file.path).pipe(Effect.mapError(stale));

    if (Number(info.size) !== target.sizeBytes || modifiedAtMs(info) !== target.modifiedAtMs) {
      return yield* stale();
    }

    yield* storeFingerprints(target, samples).pipe(
      Effect.catchTag("JobFailed", (error) => Effect.logWarning(error.message)),
    );
  }

  return samples.intro !== undefined || samples.credits !== undefined ? samples : undefined;
});

/**
 * Extract audio fingerprints, visual credit candidates, and bounded subtitle cues for one file.
 * Safe to run concurrently across files in the same season or different seasons.
 */
export const extractFileSignals = Effect.fn("Segments.extractFileSignals")(function* (
  file: CheckedMediaFile,
  target: SegmentInput,
) {
  const prior = target.segments;

  // An epilogue can use the same black title cards as the credits that follow.
  const namedCredits = prior.find(
    (segment) => segment.kind === "credits" && segment.source === "chapter",
  );

  const audio = yield* extractAudio(file, target);

  const visual = yield* detectVisual(file, target.durationMs, {
    stingerHint: target.stingerHint === true,
    hasCreditChapter: namedCredits !== undefined,
    creditChapterStartMs: namedCredits?.startMs,
  }).pipe(Effect.orElseSucceed(() => prior.filter((segment) => segment.source === "visual")));

  const subtitleTracks = yield* readSubtitleTracks(file, target.durationMs, target.episode);

  return { audio, visual, subtitleTracks } satisfies ExtractedSignals;
});

/**
 * Match cached season fingerprints and resolve final segments for `target` and its peers using
 * already-extracted file signals. Runs in memory plus one bounded SQLite read.
 */
export const finalizeSegments = Effect.fn("Segments.finalizeSegments")(function* (
  file: CheckedMediaFile,
  target: SegmentInput,
  peers: readonly SegmentInput[],
  signals: ExtractedSignals,
) {
  let matches = new Map<string, MediaSegment[]>();

  if (signals.audio !== undefined && target.episode && file.probe.audio.length > 0) {
    // The job supplies one file per other episode, prioritizing seeds. Never open a peer's path.
    const peerList = peers.slice(0, 20);

    const cached = yield* loadFingerprints(peerList).pipe(
      Effect.catchTag("JobFailed", (error) =>
        Effect.logWarning(error.message).pipe(Effect.as(undefined)),
      ),
    );

    if (cached !== undefined) {
      cached.set(target.fileId, signals.audio);
      const episodes = [target, ...peerList];

      matches = yield* matchSeason(
        episodes.map(({ fileId, durationMs, seed, segments }) =>
          Object.assign({ fileId, durationMs, manual: seed ? segments : [] }, cached.get(fileId)),
        ),
      );
    }
  }

  const prior = target.segments;

  const candidates = prior.filter(
    (segment) =>
      !detectedSegment(segment) ||
      // A subtitle cue can shorten and displace a chapter or imported marker. Keep that
      // protection until the scanner invalidates it on a sidecar or file change.
      (segment.source === "subtitle" && segment.kind === "credits" && !segment.final),
  );

  const namedCredits = prior.find(
    (segment) => segment.kind === "credits" && segment.source === "chapter",
  );

  candidates.push(
    ...signals.visual.filter((segment) => segment.startMs >= (namedCredits?.startMs ?? 0)),
    ...(matches.get(target.fileId) ?? []),
  );

  const detected = applySubtitleTracks(
    file,
    signals.subtitleTracks,
    target.durationMs,
    target.episode,
    candidates,
  );

  matches.set(target.fileId, resolveSegments(detected, target.durationMs).filter(detectedSegment));

  return matches;
});

/**
 * Revisit cached peers when a new episode or manual seed arrives. Only the target gets a full
 * analysis. Other entries carry audio evidence alone, with the catalog checking each revision.
 */
export const analyzeSegments = Effect.fn("Segments.analyzeSegments")(function* (
  file: CheckedMediaFile,
  target: SegmentInput,
  peers: readonly SegmentInput[],
) {
  const signals = yield* extractFileSignals(file, target);

  return yield* finalizeSegments(file, target, peers, signals);
});
