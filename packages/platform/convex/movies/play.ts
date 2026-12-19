import { register } from "../../commands/movies/play";
import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { deviceSkew } from "../core/lib/deviceClock";
import { fail } from "../core/lib/errors";
import { reachOf } from "../core/permissions/grants";
import { playableBy } from "../core/permissions/items";
import { issuePersonalTicket } from "../core/tickets";
import { registerWithArtworkTickets } from "./artwork";
import { BOUNDS } from "./bounds";
import { mayPlayFile } from "./playable";
import { choosePlayableFile, presentEpisode, presentMediaFile } from "./present";
import {
  findProgress,
  isFinished,
  nextWatchGeneration,
  reachedEnd,
  recentPrevious,
  resolveEpisode,
  writeProgress,
} from "./viewing";
import { recordViewing } from "./viewings";
import { insertPlaybackStart } from "./write";

const NO_TITLE = "No such title";

const milliseconds = (value: number, what: string): number =>
  Number.isSafeInteger(value) && value >= 0
    ? value
    : fail("invalid_args", `${what} are whole milliseconds, 0 or more`);

/** The widest offset from UTC a device may report: UTC−18:00 to UTC+18:00, in minutes. */
const MAX_UTC_OFFSET_MINUTES = 18 * 60;

const utcOffset = (value: number): number =>
  Number.isSafeInteger(value) && Math.abs(value) <= MAX_UTC_OFFSET_MINUTES
    ? value
    : fail("invalid_args", "UTC offsets are whole minutes within 18 hours");

const liveTitle = async (db: DatabaseReader, file: Doc<"mediaFiles">) => {
  const title = await db.get(file.titleId);

  return title === null || title.purging === true ? fail("not_found", NO_TITLE) : title;
};

export const { start, report, reportOffline } = registerWithArtworkTickets(register, {
  start: async (ctx, { titleId, episodeId, fileId, capabilities }, caller) => {
    const found = await ctx.db.get(titleId);
    const title = found === null || found.purging === true ? fail("not_found", NO_TITLE) : found;
    const reach = await reachOf(ctx.db, caller);
    const decide = playableBy(ctx.db, reach);

    if (
      reach.lent === null &&
      !(await decide({ domain: "movies", ref: { type: "title", id: title._id } }))
    ) {
      return fail("not_found", NO_TITLE);
    }

    const selected =
      fileId === undefined
        ? null
        : ((await ctx.db.get(fileId)) ?? fail("not_found", "No such file for this title"));

    const extra = selected?.extra ? selected : null;

    if (extra && (extra.titleId !== titleId || extra.missing || episodeId !== undefined)) {
      return fail("not_found", "No such extra");
    }

    const episode = extra ? null : await resolveEpisode(ctx.db, caller.userId, title, episodeId);

    if (!extra && title.kind === "show" && episode === null) {
      return fail("not_found", "This show has no episodes to play");
    }

    const saved = extra
      ? null
      : await findProgress(ctx.db, caller.userId, title._id, episode?._id ?? null);

    const file =
      extra ??
      (await choosePlayableFile(ctx.db, title, episode, selected, {
        lastPlayed: saved?.fileId ?? null,
        client: capabilities ?? null,
      }));

    if (!(await mayPlayFile(decide, title, episode, file))) {
      return fail("not_found", NO_TITLE);
    }

    const playbackId = crypto.randomUUID();

    // The ticket names this start's playback, so every start has its own ticket and stream.
    const ticket = await issuePersonalTicket(ctx, caller, {
      playback: playbackId,
      resource: { kind: "file", id: file._id },
      purpose: "play",
    });

    const startedAt = Date.now();

    if (!extra)
      await insertPlaybackStart(ctx.db, {
        userId: caller.userId,
        fileId: file._id,
        playbackId,
        startedAt,
      });

    return {
      titleId: title._id,
      episodeId: episode?._id ?? null,
      episode: episode === null ? null : presentEpisode(episode, saved),
      file: presentMediaFile(file),
      resumePositionMs: saved === null || isFinished(saved) ? 0 : saved.positionMs,
      recentPrevious: await recentPrevious(ctx.db, caller.userId, episode, startedAt),
      playbackId,
      startedAt,
      ticket: ticket.ticket,
      expiresAt: ticket.expiresAt,
    };
  },
  report: async (ctx, args, caller) => {
    const { fileId, positionMs, durationMs, event, playbackId, startedAt, viewing } = args;

    milliseconds(positionMs, "Positions");
    milliseconds(startedAt, "Start times");

    if (playbackId.length === 0 || playbackId.length > BOUNDS.playbackId) {
      return fail("invalid_args", "This playback id did not come from movies.play.start");
    }

    if (durationMs !== undefined) milliseconds(durationMs, "Durations");

    if (viewing !== undefined) {
      milliseconds(viewing.watchedMs, "Watched times");
      utcOffset(viewing.utcOffsetMinutes);
    }

    const file = (await ctx.db.get(fileId)) ?? fail("not_found", "No such file");
    const title = await liveTitle(ctx.db, file);
    const episode = file.episodeId === null ? null : await ctx.db.get(file.episodeId);

    if (
      !(await mayPlayFile(playableBy(ctx.db, await reachOf(ctx.db, caller)), title, episode, file))
    ) {
      return fail("not_found", "No such file");
    }

    if (file.extra) return { applied: false, watched: false };
    const now = Date.now();
    const duration = durationMs ?? file.probe.durationMs;

    const receipt = await writeProgress(ctx, {
      userId: caller.userId,
      titleId: title._id,
      episodeId: file.episodeId,
      fileId: file._id,
      positionMs,
      durationMs: duration,
      playback: true,
      watched: event === "ended" || reachedEnd(positionMs, duration, file.watchedAtMs),
      playedAt: now,
      origin: { playId: playbackId, startedAt: Math.min(startedAt, now) },
    });

    if (receipt.applied) await nextWatchGeneration(ctx, caller.userId, title._id);

    if (viewing !== undefined) {
      await recordViewing(ctx, {
        userId: caller.userId,
        title,
        episode,
        file,
        key: { kind: "streamed", playbackId },
        deviceId: caller.deviceId,
        startedAt: Math.min(startedAt, now),
        at: now,
        fromPositionMs: positionMs,
        positionMs,
        durationMs: duration,
        watchedMs: viewing.watchedMs,
        session: viewing.session,
        utcOffsetMinutes: viewing.utcOffsetMinutes,
      });
    }

    return receipt;
  },
  reportOffline: async (ctx, args, caller) => {
    milliseconds(args.positionMs, "Positions");
    milliseconds(args.durationMs, "Durations");
    milliseconds(args.playedAt, "Play times");

    const now = Date.now();
    const skew = deviceSkew(args, now);

    if (args.viewing !== undefined) {
      milliseconds(args.viewing.startedAt, "Start times");
      milliseconds(args.viewing.fromPositionMs, "Positions");
      milliseconds(args.viewing.watchedMs, "Watched times");
      utcOffset(args.viewing.utcOffsetMinutes);
    }

    const file = (await ctx.db.get(args.fileId)) ?? fail("not_found", "No such file");
    const title = await liveTitle(ctx.db, file);
    const episode = file.episodeId === null ? null : await ctx.db.get(file.episodeId);

    if (
      !(await mayPlayFile(playableBy(ctx.db, await reachOf(ctx.db, caller)), title, episode, file))
    ) {
      return fail("not_found", "No such file");
    }

    if (file.extra) return { applied: false, watched: false };
    const onServerClock = (deviceTime: number) => Math.min(Math.max(0, deviceTime + skew), now);

    const playedAt = onServerClock(args.playedAt);

    if (args.viewing !== undefined) {
      await recordViewing(ctx, {
        userId: caller.userId,
        title,
        episode,
        file,
        key: { kind: "offline", offlineAt: args.viewing.startedAt },
        deviceId: caller.deviceId,
        startedAt: Math.min(onServerClock(args.viewing.startedAt), playedAt),
        at: playedAt,
        fromPositionMs: args.viewing.fromPositionMs,
        positionMs: args.positionMs,
        durationMs: args.durationMs,
        watchedMs: args.viewing.watchedMs,
        session: false,
        utcOffsetMinutes: args.viewing.utcOffsetMinutes,
      });
    }

    const saved = await findProgress(ctx.db, caller.userId, title._id, file.episodeId);

    if (saved !== null && saved.lastPlayedAt >= playedAt) {
      return { applied: false, watched: saved.watched };
    }

    const receipt = await writeProgress(ctx, {
      userId: caller.userId,
      titleId: title._id,
      episodeId: file.episodeId,
      fileId: file._id,
      positionMs: args.positionMs,
      durationMs: args.durationMs,
      playback: true,
      watched: reachedEnd(args.positionMs, args.durationMs, file.watchedAtMs),
      playedAt,
      origin: null,
    });

    if (receipt.applied) await nextWatchGeneration(ctx, caller.userId, title._id);

    return receipt;
  },
});
