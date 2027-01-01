import type { Infer } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { foldersOf, isInside } from "../core/folders";
import { enqueue } from "../core/jobs/queue";
import { activeJobFor } from "../core/jobs/store";
import type { JobCtx } from "../core/jobs/store";
import { fail } from "../core/lib/errors";
import { sha256Hex } from "../core/lib/sha256";
import { requireTitle } from "./access";
import { contentRevision } from "./trickplayState";
import type { subtitleTiming } from "./validators";

export type SubtitleTiming = Infer<typeof subtitleTiming>;

/** A file whose subtitles `caller` may list, or with `edit` change, with its title and episode. */
export const subtitleFile = async (
  db: DatabaseReader,
  caller: Caller,
  fileId: Id<"mediaFiles">,
  edit: boolean,
) => {
  const file = await db.get(fileId);

  if (file === null || file.missing || file.extra) return fail("not_found", "No such file");
  const { title } = await requireTitle(db, caller, edit ? "edit" : "view", file.titleId);
  const episode = file.episodeId === null ? null : await db.get(file.episodeId);

  if (
    file.libraryId !== title.libraryId ||
    (title.kind === "show" ? episode?.titleId !== title._id : file.episodeId !== null) ||
    !(await foldersOf(db, file.libraryId)).some((root) => isInside(file.path, root))
  )
    return fail("not_found", "No such file");

  return { file, title, episode, tracks: file.downloadedSubtitles ?? [] };
};

/** The track ID the server gives a subtitle beside the video (`subtitle-tracks.ts`). */
export const sidecarId = (fileName: string): string =>
  `x${sha256Hex(fileName.split(/[\\/]/u).at(-1) ?? fileName).slice(0, 12)}`;

/** The subtitle files that can be timed: the downloaded ones and the ones beside the video. */
export const subtitleFileIds = (file: Doc<"mediaFiles">): ReadonlyArray<string> => [
  ...(file.downloadedSubtitles ?? []).map(({ id }) => id),
  ...file.externalSubtitles.map(({ fileName }) => sidecarId(fileName)),
];

/** What the last check found for a subtitle in the file's contents now, if one did. */
export const timingOf = (file: Doc<"mediaFiles">, trackId: string): SubtitleTiming | undefined =>
  file.subtitleTimings?.find(
    (timing) => timing.trackId === trackId && timing.revision === contentRevision(file),
  );

/** The file's timings with one put in or replaced, and those of subtitles it lost dropped. */
export const withTiming = (
  file: Doc<"mediaFiles">,
  timing: SubtitleTiming,
): Array<SubtitleTiming> => {
  const present = new Set(subtitleFileIds(file));

  return [
    ...(file.subtitleTimings ?? []).filter(
      ({ trackId }) => trackId !== timing.trackId && present.has(trackId),
    ),
    timing,
  ];
};

const payloadOf = (file: Doc<"mediaFiles">, trackId: string) => ({
  kind: "movies.subtitles" as const,
  fileId: file._id,
  trackId,
  revision: contentRevision(file),
});

/** Queues the check of one subtitle against the file as it is now. */
export const queueTiming = async (
  ctx: JobCtx,
  file: Doc<"mediaFiles">,
  trackId: string,
): Promise<void> => {
  await enqueue(ctx, payloadOf(file, trackId));
};

/** Queues the check of each downloaded subtitle that has none for the file as it is now. */
export const queueDownloadTimings = async (ctx: JobCtx, file: Doc<"mediaFiles">): Promise<void> => {
  if (file.missing) return;

  const untimed = (file.downloadedSubtitles ?? []).filter(
    ({ id }) => timingOf(file, id) === undefined,
  );

  await Promise.all(untimed.map(({ id }) => queueTiming(ctx, file, id)));
};

const stateOf = ({ outcome, original }: SubtitleTiming) => {
  if (outcome === "moved") return original ? ("original" as const) : ("synced" as const);

  return outcome;
};

/** How a subtitle is timed, as `movies.files.subtitles` shows it; null before any check. */
export const presentTiming = async (
  db: DatabaseReader,
  file: Doc<"mediaFiles">,
  trackId: string,
) => {
  if ((await activeJobFor(db, payloadOf(file, trackId))) !== null) {
    return { state: "pending" as const, evidence: null, map: [] };
  }

  const timing = timingOf(file, trackId);

  return timing === undefined
    ? null
    : { state: stateOf(timing), evidence: timing.evidence, map: timing.map };
};
