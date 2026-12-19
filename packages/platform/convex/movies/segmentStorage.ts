import type { WithoutSystemFields } from "convex/server";
import { compareValues } from "convex/values";

import { classifyChapters } from "@lar-media/contracts/segment-chapters";
import { resolveSegments, watchedAtMs } from "@lar-media/contracts/segments";
import type { MediaSegment } from "@lar-media/contracts/segments";

import type { Doc } from "../_generated/dataModel";
import type { DatabaseWriter } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { BOUNDS } from "./bounds";
import { replaceMediaFile } from "./write";

type File = Doc<"mediaFiles">;

type Fields = WithoutSystemFields<File>;

type Suppression = NonNullable<File["suppressedSegments"]>[number];

const detected = (segment: MediaSegment): boolean =>
  segment.source === "audio" || segment.source === "visual" || segment.source === "subtitle";

const imported = (segment: MediaSegment): boolean =>
  segment.source === "plex" || segment.source === "jellyfin";

const blocked = (candidate: MediaSegment, suppressed: ReadonlyArray<Suppression>): boolean =>
  candidate.source !== "manual" &&
  suppressed.some(
    (rule) =>
      rule.kind === candidate.kind &&
      candidate.startMs < rule.endMs &&
      candidate.endMs > rule.startMs,
  );

/** Project the skip intervals and their completion rule together, before the probe is fitted. */
const resolvedFile = (file: Fields, previous: Fields | null): Fields => {
  const {
    segments: candidates = [],
    suppressedSegments = [],
    watchedAtMs: _cutoff,
    segmentVersion: _version,
    segmentSeed = false,
    ...fields
  } = file;

  const { durationMs } = file.probe;

  const segments = resolveSegments(
    [
      ...candidates.filter((candidate) => !imported(candidate)),
      // Until the worker checks for returning dialogue, imported credits
      // cannot authorize an automatic jump or an early completion.
      ...(file.importedSegments ?? []).map((segment) =>
        segment.kind === "credits" && file.segmentRevision === undefined
          ? Object.assign({}, segment, { confidence: Math.min(0.8, segment.confidence) })
          : segment,
      ),
    ].filter((candidate) => !blocked(candidate, suppressedSegments)),
    durationMs,
  );

  const cutoff = watchedAtMs(segments, durationMs);

  const changed =
    (previous !== null &&
      (previous.sizeBytes !== file.sizeBytes || previous.mtimeMs !== file.mtimeMs)) ||
    compareValues(previous?.segments ?? [], segments) !== 0 ||
    compareValues(previous?.importedSegments ?? [], file.importedSegments ?? []) !== 0 ||
    compareValues(previous?.suppressedSegments ?? [], suppressedSegments) !== 0 ||
    (previous?.segmentSeed ?? false) !== segmentSeed;

  const version = (previous?.segmentVersion ?? 0) + Number(changed);

  const next: Fields = fields;

  if (segments.length > 0) next.segments = segments;

  if (suppressedSegments.length > 0) next.suppressedSegments = suppressedSegments;

  if (segmentSeed) next.segmentSeed = true;

  if (version > 0) next.segmentVersion = version;

  if (cutoff !== undefined) next.watchedAtMs = cutoff;

  return next;
};

// A changed track or correction can expose credits the last job never saw.
const pendingAnalysis = ({ segmentRevision: _revision, ...rest }: Fields): Fields => rest;

const chapterSegments = (probe: Fields["probe"]) =>
  probe.unsafeChapters === true ? [] : classifyChapters(probe.chapters, probe.durationMs);

/**
 * The probe supplies chapters synchronously. A different cut at the same path starts fresh,
 * including corrections and worker state. A sidecar edit invalidates subtitle evidence alone.
 */
export const withChapterSegments = (previous: Fields | null, file: Fields): Fields => {
  const sameCut = previous?.sizeBytes === file.sizeBytes && previous.mtimeMs === file.mtimeMs;

  const kept = sameCut
    ? (previous.segments ?? []).filter(
        (segment) =>
          segment.source !== "chapter" &&
          (segment.source !== "subtitle" || previous.sidecarDigest === file.sidecarDigest),
      )
    : [];

  const {
    segmentRevision: _revision,
    segmentSeed: _seed,
    suppressedSegments: _rules,
    importedSegments: _imports,
    ...fresh
  } = file;

  const current = previous?.sidecarDigest === file.sidecarDigest ? file : pendingAnalysis(file);

  return resolvedFile(
    { ...(sameCut ? current : fresh), segments: [...kept, ...chapterSegments(file.probe)] },
    previous,
  );
};

const fieldsOf = ({ _id, _creationTime, ...fields }: File): Fields => fields;

// A theme can carry over into dialogue. Even an unnamed chapter can shorten an
// audio match by up to two seconds, but it cannot create or extend one.
const protectChapter = (file: File, segment: MediaSegment): MediaSegment => {
  if (segment.source !== "audio" || segment.kind !== "intro" || file.probe.unsafeChapters === true)
    return segment;

  const next = file.probe.chapters.find(
    ({ startMs }) => startMs >= segment.endMs - 2000 && startMs < segment.endMs,
  );

  return next === undefined ? segment : { ...segment, endMs: next.startMs };
};

/** A worker replaces its own detections. Peer matches refresh only the audio kinds supplied. */
export const writeDetectedSegments = (
  db: DatabaseWriter,
  file: File,
  candidates: ReadonlyArray<MediaSegment>,
  revision: string | undefined,
): Promise<File> => {
  const incoming = candidates.filter((segment) =>
    revision === undefined ? segment.source === "audio" : detected(segment),
  );

  const kinds = new Set(incoming.map((segment) => segment.kind));

  const kept = (file.segments ?? []).filter((segment) =>
    revision === undefined
      ? segment.source !== "audio" || !kinds.has(segment.kind)
      : !detected(segment),
  );

  const fields = fieldsOf(file);

  if (revision !== undefined) fields.segmentRevision = revision;

  fields.segments = [...kept, ...incoming.map((segment) => protectChapter(file, segment))];

  return replaceMediaFile(db, file, resolvedFile(fields, file));
};

/** Refresh markers from each importer represented in this batch. */
export const writeImportedSegments = (
  db: DatabaseWriter,
  file: File,
  candidates: ReadonlyArray<MediaSegment>,
): Promise<File> => {
  const incoming = resolveSegments(candidates.filter(imported), file.probe.durationMs);

  const kept = (file.importedSegments ?? []).filter(
    (segment) => !incoming.some((item) => item.source === segment.source),
  );

  const importedSegments = [...kept, ...incoming];

  if (compareValues(file.importedSegments ?? [], importedSegments) === 0)
    return Promise.resolve(file);

  const fields = pendingAnalysis(fieldsOf(file));

  return replaceMediaFile(db, file, resolvedFile({ ...fields, importedSegments }, file));
};

/** Apply an editor's entire correction set or reject it if any manual interval cannot survive. */
export const writeManualSegments = (
  db: DatabaseWriter,
  file: File,
  candidates: ReadonlyArray<MediaSegment>,
  suppressed: ReadonlyArray<Suppression>,
  seed: boolean,
): Promise<File> => {
  const kept = (file.segments ?? []).filter((segment) => segment.source !== "manual");

  const fields = resolvedFile(
    {
      ...pendingAnalysis(fieldsOf(file)),
      segments: [...kept, ...chapterSegments(file.probe), ...candidates],
      suppressedSegments: [...suppressed],
      segmentSeed: seed,
    },
    file,
  );

  if (
    suppressed.length > BOUNDS.suppressedSegments ||
    (fields.segments ?? []).filter((segment) => segment.source === "manual").length !==
      candidates.length
  ) {
    return fail("invalid_args", "Check segment limits, time ranges and overlaps");
  }

  return replaceMediaFile(db, file, fields);
};
