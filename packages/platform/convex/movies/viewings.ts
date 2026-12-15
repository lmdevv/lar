import { v } from "convex/values";

import type { Handlers as HistoryHandlers } from "../../commands/movies/history";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { MOST_PLAYED_MS } from "../core/lib/deviceClock";
import { deletePlaybackStart, insertPlaybackStart, insertViewing, patchViewing } from "./write";

/**
 * Which start a viewing is: a streamed one by its `movies.play.start` playback id, which
 * `movies.play.report` keeps within `BOUNDS.playbackId`, or an offline one by its file and its
 * start on the device's clock.
 */
export type ViewingKey =
  | { readonly kind: "streamed"; readonly playbackId: string }
  | { readonly kind: "offline"; readonly offlineAt: number };

/** One progress report as the viewing history records it. */
export interface ViewingReport {
  readonly userId: Id<"users">;
  readonly title: Doc<"titles">;
  readonly episode: Doc<"episodes"> | null;
  readonly file: Doc<"mediaFiles">;
  readonly key: ViewingKey;
  readonly deviceId: Id<"devices"> | null;
  /**
   * When the viewing started and when this report says it played to, both server time: a streamed
   * report's `at` is when it arrived.
   */
  readonly startedAt: number;
  readonly at: number;
  /** Where the viewing started, which only its first report records. */
  readonly fromPositionMs: number;
  readonly positionMs: number;
  readonly durationMs: number;
  /** The player's count of how long the picture played since the start. */
  readonly watchedMs: number;
  readonly session: boolean;
  readonly utcOffsetMinutes: number;
}

const viewingOf = (
  db: DatabaseReader,
  userId: Id<"users">,
  fileId: Id<"mediaFiles">,
  key: ViewingKey,
): Promise<Doc<"viewings"> | null> =>
  key.kind === "streamed"
    ? db
        .query("viewings")
        .withIndex("by_user_playback", (q) =>
          q.eq("userId", userId).eq("playbackId", key.playbackId),
        )
        .unique()
    : db
        .query("viewings")
        .withIndex("by_user_file_offline", (q) =>
          q.eq("userId", userId).eq("fileId", fileId).eq("offlineAt", key.offlineAt),
        )
        .unique();

/** Allows for coarse player readings and short differences between wall and monotonic clocks. */
const STREAM_CLOCK_ALLOWANCE_MS = 2_000;

/** One SDK progress interval can precede the first report of a stream started across an upgrade. */
const FIRST_INTERVAL_MS = 10_000;

/**
 * Drops start records after the longest count plus a day for late reports. Viewing history keeps
 * its own start and last-report times.
 */
export const sweepPlaybackStarts = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const batchSize = 500;
    const cutoff = Date.now() - 2 * MOST_PLAYED_MS;

    const expired = await ctx.db
      .query("moviePlaybackStarts")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .take(batchSize);

    await Promise.all(expired.map((start) => deletePlaybackStart(ctx.db, start._id)));

    if (expired.length === batchSize) {
      await ctx.scheduler.runAfter(1_000, internal.movies.viewings.sweepPlaybackStarts, {});
    }

    return null;
  },
});

/**
 * Records a player's cumulative watched time. For a stream, elapsed time runs from the start
 * the server issued through receipt of the report, so queued reports can catch up. Players
 * already divide picture movement by playback rate. An older stream without a start record uses
 * the first observed report and carries forward time already recorded. A download's count is
 * device-reported and bounded per viewing. Its wall clock can jump and upload can be delayed.
 * Lower counts and older retries leave the viewing's watched time and position intact.
 */
export const recordViewing = async (
  ctx: Pick<MutationCtx, "db">,
  report: ViewingReport,
): Promise<void> => {
  const { title, episode, file, key } = report;

  const [existing, start] = await Promise.all([
    viewingOf(ctx.db, report.userId, file._id, key),
    key.kind === "streamed"
      ? ctx.db
          .query("moviePlaybackStarts")
          .withIndex("by_user_playback", (q) =>
            q.eq("userId", report.userId).eq("playbackId", key.playbackId),
          )
          .unique()
      : null,
  ]);

  if (start !== null && start.fileId !== file._id) return;

  if (existing !== null && existing.fileId !== file._id) return;

  const observedStart =
    start?.startedAt ??
    (existing === null
      ? Math.min(report.at, Math.max(report.startedAt, report.at - FIRST_INTERVAL_MS))
      : Math.min(existing._creationTime, existing.lastAt - existing.watchedMs));

  // Anchor an older stream once so report jitter cannot earn a new allowance with every tick.
  if (key.kind === "streamed" && start === null) {
    await insertPlaybackStart(ctx.db, {
      userId: report.userId,
      fileId: file._id,
      playbackId: key.playbackId,
      startedAt: observedStart,
    });
  }

  const streamLimit = Math.max(0, report.at - observedStart) + STREAM_CLOCK_ALLOWANCE_MS;
  const claimed = Math.min(report.watchedMs, MOST_PLAYED_MS);
  const plausible = key.kind === "offline" || claimed <= streamLimit;
  const watchedMs = plausible ? claimed : (existing?.watchedMs ?? 0);

  if (existing === null) {
    await insertViewing(ctx.db, {
      userId: report.userId,
      titleId: title._id,
      episodeId: episode?._id ?? null,
      fileId: file._id,
      playbackId: key.kind === "streamed" ? key.playbackId : null,
      offlineAt: key.kind === "offline" ? key.offlineAt : null,
      startedAt: Math.min(start?.startedAt ?? report.startedAt, report.at),
      lastAt: report.at,
      watchedMs,
      fromPositionMs: report.fromPositionMs,
      toPositionMs: report.positionMs,
      durationMs: report.durationMs,
      session: report.session,
      deviceId: report.deviceId,
      utcOffsetMinutes: report.utcOffsetMinutes,
      name: title.overrides?.name ?? title.name,
      episode:
        episode === null
          ? null
          : {
              seasonNumber: episode.seasonNumber,
              episodeNumber: episode.episodeNumber,
              name: episode.name,
            },
    });

    return;
  }

  const newest =
    plausible &&
    (watchedMs > existing.watchedMs ||
      (watchedMs === existing.watchedMs && report.at >= existing.lastAt));

  await patchViewing(ctx.db, existing._id, {
    watchedMs: Math.max(existing.watchedMs, watchedMs),
    toPositionMs: newest ? report.positionMs : existing.toPositionMs,
    lastAt: newest ? Math.max(existing.lastAt, report.at) : existing.lastAt,
    session: existing.session || report.session,
  });
};

/** A viewing as `movies.history.viewings` lists it. */
type Viewing = Awaited<ReturnType<HistoryHandlers["viewings"]>>["page"][number];

/** A viewing row as `movies.history.viewings` lists it, offline when it has no playback id. */
export const presentViewing = (row: Doc<"viewings">): Viewing => ({
  titleId: row.titleId,
  episodeId: row.episodeId,
  fileId: row.fileId,
  name: row.name,
  episode: row.episode,
  startedAt: row.startedAt,
  lastAt: row.lastAt,
  watchedMs: row.watchedMs,
  fromPositionMs: row.fromPositionMs,
  toPositionMs: row.toPositionMs,
  durationMs: row.durationMs,
  session: row.session,
  offline: row.playbackId === null,
  deviceId: row.deviceId,
  utcOffsetMinutes: row.utcOffsetMinutes,
});
