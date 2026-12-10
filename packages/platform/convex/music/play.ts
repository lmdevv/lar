import { register } from "../../commands/music/play";
import type { Handlers } from "../../commands/music/play";
import type { Doc, Id } from "../_generated/dataModel";
import { fail } from "../core/lib/errors";
import { reachOf } from "../core/permissions/grants";
import { issuePersonalTicket } from "../core/tickets";
import { cost, repeated } from "./budget";
import { MUSIC_BOUNDS, TABLE_BYTES } from "./fit";
import { scheduleRequest } from "./lyricLookups";
import { personMeter, playDecider, readDecided } from "./person";
import { musicStore } from "./write";
import type { MusicStore } from "./write";

const NO_TRACK = "No such track";

/** Offline plays one report records at most. */
const OFFLINE_PLAYS_MAX = 500;

/**
 * What recording one offline play costs besides reading its track: the lookup that finds it
 * recorded already, and its insert.
 */
const OFFLINE_PLAY_COST = cost(1, 1, TABLE_BYTES.plays, TABLE_BYTES.plays);

/** Starts one `music.play.end` records at most: a guest's 50 fit one call at their worst. */
const LISTENS_MAX = 50;

/**
 * What recording one start costs besides reading its track: the lookup that finds it recorded
 * already, and its insert.
 */
const LISTEN_COST = cost(1, 1, TABLE_BYTES.listens, TABLE_BYTES.listens);

/** The furthest any time zone is from UTC, in minutes. */
const UTC_OFFSET_MOST = 14 * 60;

/** One start as `music.play.end` takes it. */
type SentListen = Parameters<Handlers["end"]>[1]["listens"][number];

const wholeMs = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/**
 * Whether a start can be recorded at all: its times are whole milliseconds and its playback id
 * one `music.play.start` could have made. One that cannot is left out rather than refusing the
 * call, which would hold back every start sent with it.
 */
const recordable = (listen: SentListen): boolean =>
  wholeMs(listen.startedAt) &&
  wholeMs(listen.endedAt) &&
  Number.isFinite(listen.heardMs) &&
  Number.isFinite(listen.utcOffsetMinutes) &&
  (listen.playbackId === null ||
    (listen.playbackId.length > 0 && listen.playbackId.length <= MUSIC_BOUNDS.playbackId));

/** What makes a start the same start when it is sent again: its playback, or a copy's start. */
const sameStart = (listen: SentListen): string =>
  listen.playbackId === null
    ? `copy:${listen.trackId}@${listen.startedAt}`
    : `playback:${listen.playbackId}`;

const recordedAlready = async (
  store: MusicStore,
  userId: Id<"users">,
  listen: SentListen,
): Promise<boolean> => {
  const { playbackId } = listen;

  const found =
    playbackId === null
      ? await store.first("listens", (q) =>
          q.withIndex("by_user_track_offline", (index) =>
            index
              .eq("userId", userId)
              .eq("trackId", listen.trackId)
              .eq("offlineAt", listen.startedAt),
          ),
        )
      : await store.first("listens", (q) =>
          q.withIndex("by_user_playback", (index) =>
            index.eq("userId", userId).eq("playbackId", playbackId),
          ),
        );

  return found !== null;
};

const clamp = (value: number, least: number, most: number): number =>
  Math.min(most, Math.max(least, value));

/**
 * Song time a start heard, at most the time between its start and its end: a twentieth more for a
 * session's follower catching up, and a second for the engine's last report landing late.
 */
const heardWithin = (heardMs: number, startedAt: number, endedAt: number): number =>
  clamp(Math.round(heardMs), 0, Math.round((endedAt - startedAt) * 1.05) + 1000);

/**
 * The listening log row of `listen`, its times moved onto the server's clock by `clockOffsetMs`,
 * and none later than `now`.
 */
const listenRow = (
  userId: Id<"users">,
  deviceId: Id<"devices"> | null,
  track: Doc<"tracks">,
  listen: SentListen,
  clockOffsetMs: number,
  now: number,
) => {
  const startedAt = clamp(listen.startedAt + clockOffsetMs, 0, now);
  const endedAt = clamp(listen.endedAt + clockOffsetMs, startedAt, now);

  return {
    userId,
    trackId: track._id,
    albumId: track.albumId,
    playbackId: listen.playbackId,
    offlineAt: listen.playbackId === null ? listen.startedAt : null,
    startedAt,
    endedAt,
    heardMs: heardWithin(listen.heardMs, startedAt, endedAt),
    durationMs: track.durationMs,
    end: listen.end,
    autoplay: listen.autoplay,
    session: listen.session,
    deviceId,
    utcOffsetMinutes: clamp(Math.round(listen.utcOffsetMinutes), -UTC_OFFSET_MOST, UTC_OFFSET_MOST),
    title: track.title,
    artist: track.artistName,
    album: track.albumTitle,
  };
};

const milliseconds = (value: number, what: string): number =>
  Number.isSafeInteger(value) && value >= 0
    ? value
    : fail("invalid_args", `${what} are whole milliseconds, 0 or more`);

const clockOffset = (value: number): number =>
  Number.isSafeInteger(value)
    ? value
    : fail("invalid_args", "Clock offsets are whole milliseconds");

/**
 * How far the server's clock runs ahead of a device's: the offset it measured, or for an app build
 * that sends only its clock as it sent the call, the time since then, which also counts the call's
 * wait for delivery.
 */
const deviceSkew = (
  { clockOffsetMs, sentAt }: { readonly clockOffsetMs?: number; readonly sentAt?: number },
  now: number,
): number => {
  if (clockOffsetMs !== undefined) return clockOffset(clockOffsetMs);

  if (sentAt !== undefined) return now - milliseconds(sentAt, "Send times");

  return fail("invalid_args", "Send clockOffsetMs");
};

export const { start, report, reportOffline, end } = register({
  start: async (ctx, { trackId }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const store = musicStore(ctx.db, personMeter(reach));
    const track = await store.get("tracks", trackId);

    if (
      track === null ||
      track.missing ||
      !(await playDecider(ctx.db, reach, store.meter).decide(track))
    ) {
      return fail("not_found", NO_TRACK);
    }

    // A song that starts playing gets its lyrics looked up on LRCLIB, unless its own files hold
    // synced lyrics, which LRCLIB never replaces.
    if (!track.lyricsSynced) await scheduleRequest(ctx, track._id);

    const playbackId = crypto.randomUUID();

    // The ticket names this start's playback, so every start has its own ticket and stream.
    const ticket = await issuePersonalTicket(ctx, caller, {
      playback: playbackId,
      resource: { kind: "track", id: track._id },
      purpose: "play",
    });

    return {
      trackId: track._id,
      playbackId,
      startedAt: Date.now(),
      ticket: ticket.ticket,
      expiresAt: ticket.expiresAt,
    };
  },
  report: async (ctx, { trackId, playbackId }, caller) => {
    if (playbackId.length === 0 || playbackId.length > MUSIC_BOUNDS.playbackId) {
      return fail("invalid_args", "This playback id did not come from music.play.start");
    }

    const reach = await reachOf(ctx.db, caller);
    const store = musicStore(ctx.db, personMeter(reach));
    const track = await store.get("tracks", trackId);

    if (track === null || !(await playDecider(ctx.db, reach, store.meter).decide(track))) {
      return fail("not_found", NO_TRACK);
    }

    const recorded = await store.first("plays", (q) =>
      q.withIndex("by_user_playback", (index) =>
        index.eq("userId", caller.userId).eq("playbackId", playbackId),
      ),
    );

    if (recorded !== null) return { recorded: false };

    await store.insertPlay({
      userId: caller.userId,
      trackId: track._id,
      albumId: track.albumId,
      playedAt: Date.now(),
      playbackId,
      offlineAt: null,
    });

    return { recorded: true };
  },
  reportOffline: async (ctx, { plays, ...clock }, caller) => {
    if (plays.length > OFFLINE_PLAYS_MAX) {
      return fail("invalid_args", `Report at most ${OFFLINE_PLAYS_MAX} plays at once`);
    }

    const now = Date.now();
    const skew = deviceSkew(clock, now);

    for (const play of plays) milliseconds(play.playedAt, "Play times");

    const reach = await reachOf(ctx.db, caller);
    const store = musicStore(ctx.db, personMeter(reach));

    const unique = [
      ...new Map(plays.map((play) => [`${play.trackId}@${play.playedAt}`, play])).values(),
    ];

    const decided = await readDecided(
      store,
      playDecider(ctx.db, reach, store.meter),
      unique.map((play) => play.trackId),
      cost(
        unique.length * OFFLINE_PLAY_COST.work.ranges,
        unique.length,
        unique.length * OFFLINE_PLAY_COST.readBytes,
        unique.length * OFFLINE_PLAY_COST.writeBytes,
      ),
    );

    const playable = new Map<Id<"tracks">, Id<"albums">>(
      decided.flatMap(({ track, allowed }) =>
        track !== null && allowed ? [[track._id, track.albumId] as const] : [],
      ),
    );

    const written = await Promise.all(
      unique.map(async (play) => {
        const albumId = playable.get(play.trackId);

        if (albumId === undefined) return false;

        const known = await store.first("plays", (q) =>
          q.withIndex("by_user_track_offline", (index) =>
            index
              .eq("userId", caller.userId)
              .eq("trackId", play.trackId)
              .eq("offlineAt", play.playedAt),
          ),
        );

        if (known !== null) return false;

        await store.insertPlay({
          userId: caller.userId,
          trackId: play.trackId,
          albumId,
          playedAt: clamp(play.playedAt + skew, 0, now),
          playbackId: null,
          offlineAt: play.playedAt,
        });

        return true;
      }),
    );

    return { recorded: written.filter(Boolean).length };
  },
  end: async (ctx, { listens, clockOffsetMs }, caller) => {
    if (listens.length > LISTENS_MAX) {
      return fail("invalid_args", `Send at most ${LISTENS_MAX} starts at once`);
    }

    const skew = clockOffset(clockOffsetMs);
    const reach = await reachOf(ctx.db, caller);
    const store = musicStore(ctx.db, personMeter(reach));
    const now = Date.now();

    const unique = [
      ...new Map(listens.filter(recordable).map((one) => [sameStart(one), one])).values(),
    ];

    const decided = await readDecided(
      store,
      playDecider(ctx.db, reach, store.meter),
      unique.map((listen) => listen.trackId),
      repeated(LISTEN_COST, unique.length),
    );

    const playable = new Map(
      decided.flatMap(({ track, allowed }) =>
        track !== null && allowed ? [[track._id, track] as const] : [],
      ),
    );

    const written = await Promise.all(
      unique.map(async (listen) => {
        const track = playable.get(listen.trackId);

        if (track === undefined || (await recordedAlready(store, caller.userId, listen))) {
          return false;
        }

        await store.insertListen(
          listenRow(caller.userId, caller.deviceId, track, listen, skew, now),
        );

        return true;
      }),
    );

    return { recorded: written.filter(Boolean).length };
  },
});
