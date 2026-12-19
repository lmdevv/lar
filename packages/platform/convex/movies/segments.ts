import { compareValues } from "convex/values";

import { MAX_SEGMENTS, MIN_SEGMENT_MS, visibleSegment } from "@lar-media/contracts/segments";

import { register } from "../../commands/movies/segments";
import type { Handlers } from "../../commands/movies/segments";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { fail } from "../core/lib/errors";
import { paginateAtMost } from "../core/lib/paginate";
import { can, itemOf } from "../core/permissions/policy";
import { mayActOnTitle, requireTitle } from "./access";
import { BOUNDS } from "./bounds";
import { titleFacts } from "./items";
import { FILES_ON_DISK, filesOnDisk } from "./present";
import { CALL_READS, EPISODE_GET } from "./reads";
import { queueSegmentAnalysis } from "./segmentState";
import { writeManualSegments } from "./segmentStorage";

type Edit = Parameters<Handlers["edit"]>[1];

type File = Doc<"mediaFiles">;

/** Reserve all versions of each episode, including missing files read by filesOnDisk. */
const EPISODES_PER_PAGE = Math.floor(CALL_READS.bytes / (EPISODE_GET.bytes + FILES_ON_DISK.bytes));

const requireFile = async (
  db: DatabaseReader,
  caller: Caller,
  action: "view" | "edit",
  fileId: Id<"mediaFiles">,
) => {
  const file = await db.get(fileId);

  if (file === null || file.missing) return fail("not_found", "No such title");

  const access = await requireTitle(db, caller, action, file.titleId);

  if (access.library._id !== file.libraryId) return fail("not_found", "No such title");

  return { file, access };
};

const details = (file: File, editable: boolean) => ({
  fileId: file._id,
  durationMs: file.probe.durationMs,
  revision: file.segmentVersion ?? 0,
  segments: editable ? (file.segments ?? []) : (file.segments ?? []).filter(visibleSegment),
  suppressed: editable ? (file.suppressedSegments ?? []) : [],
  seed: editable && file.segmentSeed === true,
  canEdit: editable,
});

const validInterval = (
  { startMs, endMs }: Edit["suppressed"][number],
  durationMs: number,
): boolean =>
  Number.isSafeInteger(startMs) &&
  Number.isSafeInteger(endMs) &&
  startMs >= 0 &&
  startMs < endMs &&
  endMs <= durationMs;

const validateEdit = (file: File, { revision, segments, suppressed, seed }: Edit): void => {
  if (revision !== (file.segmentVersion ?? 0)) {
    fail("conflict", "This file or its segments changed. Reload before editing");
  }

  if (segments.length > MAX_SEGMENTS || suppressed.length > BOUNDS.suppressedSegments) {
    fail(
      "invalid_args",
      `Keep at most ${MAX_SEGMENTS} segments and ${BOUNDS.suppressedSegments} suppressed intervals`,
    );
  }

  const { durationMs } = file.probe;

  if (suppressed.some((interval) => !validInterval(interval, durationMs))) {
    fail("invalid_args", "Suppressed intervals must be within the file");
  }

  let previousEnd = 0;

  for (const segment of segments.toSorted((a, b) => a.startMs - b.startMs)) {
    if (
      !validInterval(segment, durationMs) ||
      segment.endMs - segment.startMs < MIN_SEGMENT_MS ||
      segment.startMs < previousEnd
    ) {
      fail("invalid_args", "Segments must fit the file, exceed two seconds and never overlap");
    }

    if (segment.kind === "credits" && segment.final !== (segment.endMs === durationMs)) {
      fail("invalid_args", "Only final credits must run to the end of the file");
    }

    previousEnd = segment.endMs;
  }

  const intros = segments.filter((segment) => segment.kind === "intro");
  const [intro] = intros;

  if (intros.length > 1) fail("invalid_args", "Mark only one intro per file");

  if (
    seed === true &&
    (file.episodeId === null ||
      file.probe.video.length === 0 ||
      intro === undefined ||
      intro.endMs - intro.startMs < 8_000 ||
      intro.endMs > Math.min(durationMs / 4, 600_000))
  ) {
    fail(
      "invalid_args",
      "Match an episode intro of at least eight seconds within the first quarter and first ten minutes",
    );
  }
};

/** File corrections and season audits require the same title access as editing metadata. */
export const { canEdit, get, season, edit } = register({
  canEdit: (ctx, { titleId }, caller) => mayActOnTitle(ctx.db, caller, "edit", titleId),
  get: async (ctx, { fileId }, caller) => {
    const { file, access } = await requireFile(ctx.db, caller, "view", fileId);
    const item = itemOf(access.library, access.level, titleFacts(access.title));

    return details(file, can(caller, "edit", item).allowed);
  },
  season: async (ctx, { titleId, seasonNumber, paginationOpts }, caller) => {
    const { title } = await requireTitle(ctx.db, caller, "edit", titleId);

    const page = await paginateAtMost(
      ctx,
      {
        table: "episodes",
        index: "by_title_order",
        where: [
          ["titleId", titleId],
          ["seasonNumber", seasonNumber],
        ],
      },
      paginationOpts,
      EPISODES_PER_PAGE,
    );

    return {
      ...page,
      page: await Promise.all(
        page.page.map(async (episode) => {
          const files = await filesOnDisk(ctx.db, title, episode);

          return {
            episodeId: episode._id,
            episodeNumber: episode.episodeNumber,
            name: episode.name,
            files: files.map((file) =>
              Object.assign(details(file, true), { versionName: file.versionName }),
            ),
          };
        }),
      ),
    };
  },
  edit: async (ctx, args, caller) => {
    const { file } = await requireFile(ctx.db, caller, "edit", args.fileId);

    validateEdit(file, args);

    const manual = args.segments.map((interval) => ({
      ...interval,
      source: "manual" as const,
      confidence: 1,
    }));

    const updated = await writeManualSegments(
      ctx.db,
      file,
      manual,
      args.suppressed,
      args.seed ?? false,
    );

    const restored = file.suppressedSegments?.some(
      (old) => !args.suppressed.some((kept) => compareValues(old, kept) === 0),
    );

    const removed = file.segments?.some(
      (old) => old.source === "manual" && !manual.some((kept) => compareValues(old, kept) === 0),
    );

    // Removing a correction can return to a revision already processed, but
    // its detections may have been displaced by the manual interval.
    await queueSegmentAnalysis(
      ctx,
      updated,
      args.seed === true || restored === true || removed === true,
    );

    return null;
  },
});
