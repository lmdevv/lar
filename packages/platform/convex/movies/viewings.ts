import type { Handlers as HistoryHandlers } from "../../commands/movies/history";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { MOST_PLAYED_MS } from "../core/lib/deviceClock";
import { insertViewing, patchViewing } from "./write";

/**
 * How far past the server's time from its start to its report a streamed viewing's watched time
 * may go: the player counts on its own clock, and its report reaches the server a moment after
 * it counted.
 */
const WATCHED_SLACK_MS = 5_000;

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

/**
 * Records a report in its start's viewing: the first report of a start writes its row with the
 * names the title and episode have now, and each later one moves its watched time, where it got
 * to, and when, so a report sent twice, late, or out of order changes nothing it should not. A
 * streamed report's count is cut at the server's time from the row's start to the report, plus
 * the slack; a download's, whose times are on the device's clock, at `MOST_PLAYED_MS`. A report
 * whose cut count is less than the row already has, or the same from earlier, as a download's
 * report sent again after a seek while paused, is an older one: it moves nothing but the session
 * flag.
 */
export const recordViewing = async (
  ctx: Pick<MutationCtx, "db">,
  report: ViewingReport,
): Promise<void> => {
  const { title, episode, file, key } = report;
  const existing = await viewingOf(ctx.db, report.userId, file._id, key);
  const startedAt = existing?.startedAt ?? report.startedAt;

  const watchedMs = Math.min(
    report.watchedMs,
    key.kind === "streamed" ? report.at - startedAt + WATCHED_SLACK_MS : MOST_PLAYED_MS,
  );

  if (existing === null) {
    await insertViewing(ctx.db, {
      userId: report.userId,
      titleId: title._id,
      episodeId: episode?._id ?? null,
      fileId: file._id,
      playbackId: key.kind === "streamed" ? key.playbackId : null,
      offlineAt: key.kind === "offline" ? key.offlineAt : null,
      startedAt,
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
    watchedMs > existing.watchedMs ||
    (watchedMs === existing.watchedMs && report.at >= existing.lastAt);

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
