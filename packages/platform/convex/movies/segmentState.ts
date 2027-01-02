import type { Doc } from "../_generated/dataModel";
import { enqueue } from "../core/jobs/queue";
import { activeJobFor } from "../core/jobs/store";
import type { JobCtx } from "../core/jobs/store";
import { sha256Hex } from "../core/lib/sha256";
import { contentRevision, currentManifest } from "./trickplayState";

/** Manual intervals can mask detections even when the editor has not selected a season seed. */
export const episodeRevision = (file: Doc<"mediaFiles">): string =>
  sha256Hex(
    JSON.stringify([
      file.episodeId,
      contentRevision(file),
      file.probe.durationMs,
      file.probeRevision,
      file.sidecarDigest,
      file.importedSegments,
      file.suppressedSegments,
      file.segmentSeed === true,
      file.segments?.flatMap((segment) =>
        segment.source === "manual" ? [[segment.kind, segment.startMs, segment.endMs]] : [],
      ) ?? [],
    ]),
  );

/** Thumbnails affect the target's visual analysis, but never another episode's audio match. */
export const segmentRevision = (file: Doc<"mediaFiles">): string => {
  const manifest = currentManifest(file);
  const revision = episodeRevision(file);

  return manifest === null ? revision : `${revision}:${manifest.version}`;
};

/** A job queued before thumbnails became ready can still read them when it starts. */
export const acceptsRevision = (file: Doc<"mediaFiles">, revision: string): boolean =>
  revision === episodeRevision(file) || revision === segmentRevision(file);

/** Only work already running or finished can have missed these thumbnails. */
export const thumbnailsReady = async (ctx: JobCtx, file: Doc<"mediaFiles">): Promise<void> => {
  const job = await activeJobFor(ctx.db, {
    kind: "movies.segments",
    fileId: file._id,
    revision: episodeRevision(file),
  });

  if (job?.status !== "queued") await queueSegmentAnalysis(ctx, file);
};

/** Enqueue once per input revision; `rematch` queues again, for a peer whose credits a match just found. */
export const queueSegmentAnalysis = async (
  ctx: JobCtx,
  file: Doc<"mediaFiles">,
  rematch = false,
): Promise<void> => {
  if (file.missing || file.probe.durationMs <= 0 || file.probe.video.length === 0) return;

  const revision = segmentRevision(file);

  if (rematch || file.segmentRevision !== revision) {
    await enqueue(ctx, { kind: "movies.segments", fileId: file._id, revision });
  }
};
