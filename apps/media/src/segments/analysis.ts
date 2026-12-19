import { type MediaSegment, resolveSegments } from "@lar-media/contracts/segments";
import type { SegmentInput } from "@lar-media/contracts/server-functions";
import { Effect, FileSystem, Option } from "effect";

import { JobFailed } from "../core/core-jobs.ts";
import { modifiedAtMs } from "../platform/file-info.ts";
import type { CheckedMediaFile } from "../playback/file-resolver.ts";
import { type Fingerprint, fingerprint, matchSeason } from "./audio.ts";
import { loadFingerprints, storeFingerprints } from "./cache.ts";
import { detectSubtitles } from "./subtitles.ts";
import { detectVisual } from "./visual.ts";

const stale = () =>
  new JobFailed({ message: "The file changed during segment analysis", retry: true });

const seasonMatches = Effect.fn("Segments.seasonMatches")(function* (
  file: CheckedMediaFile,
  target: SegmentInput,
  peers: readonly SegmentInput[],
) {
  if (!target.episode || file.probe.audio.length === 0) return new Map<string, MediaSegment[]>();

  // The job supplies one file per other episode, prioritizing seeds. Never open a peer's path.
  const episodes = [target, ...peers.slice(0, 20)];

  const cached = yield* loadFingerprints(episodes).pipe(
    Effect.catchTag("JobFailed", (error) =>
      Effect.logWarning(error.message).pipe(Effect.as(undefined)),
    ),
  );

  if (cached === undefined) return new Map<string, MediaSegment[]>();

  const samples: { intro?: Fingerprint; credits?: Fingerprint } = Object.assign(
    {},
    cached.get(target.fileId),
  );

  let changed = false;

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

    cached.set(target.fileId, samples);
  }

  if (!cached.has(target.fileId)) return new Map<string, MediaSegment[]>();

  return yield* matchSeason(
    episodes.map(({ fileId, durationMs, seed, segments }) =>
      Object.assign({ fileId, durationMs, manual: seed ? segments : [] }, cached.get(fileId)),
    ),
  );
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
  const matches = yield* seasonMatches(file, target, peers);
  const prior = target.segments;

  const candidates = prior.filter(
    (segment) =>
      segment.source === "chapter" ||
      segment.source === "manual" ||
      segment.source === "plex" ||
      segment.source === "jellyfin" ||
      // A subtitle cue can shorten and displace a chapter or imported marker. Keep that
      // protection until the scanner invalidates it on a sidecar or file change.
      (segment.source === "subtitle" && segment.kind === "credits" && !segment.final),
  );

  // An epilogue can use the same black title cards as the credits that follow.
  const namedCredits = prior.find(
    (segment) => segment.kind === "credits" && segment.source === "chapter",
  );

  const visual = yield* detectVisual(file, target.durationMs, {
    stingerHint: target.stingerHint === true,
    hasCreditChapter: namedCredits !== undefined,
  }).pipe(Effect.orElseSucceed(() => prior.filter((segment) => segment.source === "visual")));

  candidates.push(
    ...visual.filter((segment) => segment.startMs >= (namedCredits?.startMs ?? 0)),
    ...(matches.get(target.fileId) ?? []),
  );
  const detected = yield* detectSubtitles(file, target.durationMs, target.episode, candidates);

  matches.set(
    target.fileId,
    resolveSegments(detected, target.durationMs).filter(
      (segment) =>
        segment.source === "audio" || segment.source === "visual" || segment.source === "subtitle",
    ),
  );

  return matches;
});
