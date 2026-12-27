import type { WithoutSystemFields } from "convex/server";
import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { CLEANUP_MOST, cleanupArtistArtwork } from "./artistArtwork";
import {
  CALL_COST,
  NO_COST,
  addCost,
  cost,
  meterFrom,
  repeated,
  sumCost,
  whileBudget,
  within,
} from "./budget";
import type { Cost, Meter } from "./budget";
import { TABLE_BYTES } from "./fit";
import { addRanks, playRank } from "./heat";
import { creditsOf } from "./present";
import { atBound, musicStore } from "./write";
import type { ListeningFields, ListeningTally, MusicStore } from "./write";

/**
 * Each person's listening stats: one row per person and song, album, and artist they played
 * (`trackPlays`, `albumPlays`, `artistPlays`), holding how many plays it has, the latest, and its
 * rank (`heat.ts`). This module is their one writer. A play adds to its song's row, its album's,
 * and one row for each artist the song credits, in the mutation that stores the play, which marks
 * it `counted`; so a play is in the stats exactly once, and the plays a call adds are summed per
 * row first, so each row is written once a call. Plays stored before the stats, and plays a call
 * could not pay for, have no `counted`: `catchUp` adds them in scheduled pages, started by those
 * calls and by a cron. A row goes when its song, album, or artist is deleted.
 */

/**
 * A play to add to its person's listening stats: who made it, its song as read, the album it was
 * stored with, and when. A song may move to another album after its play is stored; the play still
 * counts toward the album it was played on, as Recently played shows it.
 */
interface Listened {
  readonly userId: Id<"users">;
  readonly track: Doc<"tracks">;
  readonly albumId: Id<"albums">;
  readonly playedAt: number;
}

/** A play to store: who made it, its song as read, when, and what keeps it stored once. */
export interface NewPlay {
  readonly userId: Id<"users">;
  readonly track: Doc<"tracks">;
  readonly playedAt: number;
  /** The `music.play.start` it came from; null for an offline play. */
  readonly playbackId: string | null;
  /** An offline play's start by its device's clock; null for a play reported live. */
  readonly offlineAt: number | null;
}

/** A stats row by what it counts: a song, an album, or an artist. */
type Subject =
  | { readonly table: "trackPlays"; readonly id: Id<"tracks"> }
  | { readonly table: "albumPlays"; readonly id: Id<"albums"> }
  | { readonly table: "artistPlays"; readonly id: Id<"artists"> };

/** What adding to one stats row costs at most: finding it, then patching it or inserting it. */
const ROW_COST = addCost(atBound.read("trackPlays"), atBound.patch("trackPlays"));

/** Inserting a play: one write of a small document. */
const PLAY_INSERT = cost(0, 1, 0, TABLE_BYTES.plays);

/** Scheduling a catch-up or a forget page, its arguments included. */
const SCHEDULING = cost(0, 1, 0, 1024);

/** Plays one catch-up page reads. */
const CATCH_UP_PLAYS = 200;

/** The plays that make a song one its person plays often, as On repeat needs (`often`). */
const OFTEN_PLAYS = 3;

/** Songs, albums, and artists one forget page goes through. */
const FORGET_SUBJECTS = 100;

/** Stats rows of one song, album, or artist one forget page deletes. */
const FORGET_ROWS = 20;

/** The rows a play adds to: its song's, its album's, and each credited artist's once. */
const subjectsOf = ({ track, albumId }: Listened): ReadonlyArray<Subject> => [
  { table: "trackPlays", id: track._id },
  { table: "albumPlays", id: albumId },
  ...[...new Set(creditsOf(track).map((credit) => credit.artistId))].map((id): Subject => ({
    table: "artistPlays",
    id,
  })),
];

const keyOf = (userId: Id<"users">, subject: Subject): string =>
  `${subject.table}:${userId}:${subject.id}`;

/**
 * The positions of the plays among `plays` that a call can still add to the stats: each one whose
 * rows, with those of the plays before it already taken, fit in what `meter` may spend within
 * `limit`, keeping `reserve` for the rest of the call and charging `perPlay` for each play taken.
 * A play skipped for its rows does not stop the next, whose rows may all be taken already.
 */
const affordable = (
  meter: Meter,
  plays: ReadonlyArray<Listened>,
  reserve: Cost,
  perPlay: Cost,
  limit: Cost,
): ReadonlySet<number> => {
  const keys = new Set<string>();
  const taken = new Set<number>();
  let spent = addCost(meter.spent(), reserve);

  for (const [index, play] of plays.entries()) {
    const fresh = new Set(
      subjectsOf(play)
        .map((subject) => keyOf(play.userId, subject))
        .filter((key) => !keys.has(key)),
    );

    const next = sumCost([spent, perPlay, repeated(ROW_COST, fresh.size)]);

    if (within(next, limit)) {
      for (const key of fresh) keys.add(key);

      spent = next;
      taken.add(index);
    }
  }

  return taken;
};

/** Two tallies of one row's plays as one. */
const merged = (left: ListeningTally, right: ListeningTally): ListeningTally => ({
  count: left.count + right.count,
  lastPlayedAt: Math.max(left.lastPlayedAt, right.lastPlayedAt),
  rank: addRanks(left.rank, right.rank),
});

/** What a song's row keeps of `tally`: the tally, and whether its plays make it played often. */
const songFields = (tally: ListeningTally): ListeningFields<"trackPlays"> => ({
  ...tally,
  often: tally.count >= OFTEN_PLAYS,
});

/** Adds `tally` to `userId`'s row for `subject`, inserting the row when there is none. */
const addTo = async (
  store: MusicStore,
  userId: Id<"users">,
  subject: Subject,
  tally: ListeningTally,
): Promise<void> => {
  switch (subject.table) {
    case "trackPlays": {
      const row = await store.first("trackPlays", (q) =>
        q.withIndex("by_user_track", (index) =>
          index.eq("userId", userId).eq("trackId", subject.id),
        ),
      );

      return row === null
        ? store.insertListening("trackPlays", { userId, trackId: subject.id, ...songFields(tally) })
        : store.setListening("trackPlays", row._id, songFields(merged(row, tally)));
    }

    case "albumPlays": {
      const row = await store.first("albumPlays", (q) =>
        q.withIndex("by_user_album", (index) =>
          index.eq("userId", userId).eq("albumId", subject.id),
        ),
      );

      return row === null
        ? store.insertListening("albumPlays", { userId, albumId: subject.id, ...tally })
        : store.setListening("albumPlays", row._id, merged(row, tally));
    }

    case "artistPlays": {
      const row = await store.first("artistPlays", (q) =>
        q.withIndex("by_user_artist", (index) =>
          index.eq("userId", userId).eq("artistId", subject.id),
        ),
      );

      return row === null
        ? store.insertListening("artistPlays", { userId, artistId: subject.id, ...tally })
        : store.setListening("artistPlays", row._id, merged(row, tally));
    }

    default: {
      const exhaustive: never = subject;

      return exhaustive;
    }
  }
};

/** Adds `plays` to their people's stats, summed per row first, so each row is written once. */
const addPlays = async (store: MusicStore, plays: ReadonlyArray<Listened>): Promise<void> => {
  const rows = new Map<
    string,
    { readonly userId: Id<"users">; readonly subject: Subject; readonly tally: ListeningTally }
  >();

  for (const play of plays) {
    const one = { count: 1, lastPlayedAt: play.playedAt, rank: playRank(play.playedAt) };

    for (const subject of subjectsOf(play)) {
      const key = keyOf(play.userId, subject);
      const known = rows.get(key);

      rows.set(key, {
        userId: play.userId,
        subject,
        tally: known === undefined ? one : merged(known.tally, one),
      });
    }
  }

  await Promise.all(
    [...rows.values()].map(async ({ userId, subject, tally }) =>
      addTo(store, userId, subject, tally),
    ),
  );
};

/**
 * Stores `plays` and adds them to their people's listening stats in the same mutation, each stats
 * row written once, as many as `store`'s meter can pay for within `limit`. A play the meter cannot
 * pay for is stored without `counted`, and a catch-up scheduled now adds it.
 */
export const recordPlays = async (
  ctx: Pick<MutationCtx, "scheduler">,
  store: MusicStore,
  plays: ReadonlyArray<NewPlay>,
  limit: Cost = CALL_COST,
): Promise<void> => {
  const listened = plays.map((play) => ({ ...play, albumId: play.track.albumId }));

  const counted = affordable(
    store.meter,
    listened,
    addCost(repeated(PLAY_INSERT, plays.length), SCHEDULING),
    NO_COST,
    limit,
  );

  await Promise.all(
    listened.map(async (play, index) => {
      const fields: WithoutSystemFields<Doc<"plays">> = {
        userId: play.userId,
        trackId: play.track._id,
        albumId: play.albumId,
        playedAt: play.playedAt,
        playbackId: play.playbackId,
        offlineAt: play.offlineAt,
      };

      if (counted.has(index)) fields.counted = true;

      return store.insertPlay(fields);
    }),
  );

  await addPlays(
    store,
    listened.filter((_, index) => counted.has(index)),
  );

  if (counted.size < plays.length) {
    store.meter.charge(SCHEDULING);
    await ctx.scheduler.runAfter(0, internal.music.listening.catchUp, {});
  }
};

/**
 * One page of the catch-up: adds up to 200 plays that have no `counted` to the listening stats,
 * as many as the call can pay for, and marks them counted in the same mutation, so a play is
 * added once however often this runs, concurrently with itself or with new plays, and wherever it
 * stops. Each play counts toward the album it was stored with. A play whose song is gone is marked
 * counted with nothing to add to. It schedules its next page while it found a full page or left
 * plays for one, and made progress.
 */
export const catchUp = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));

    const plays = await store.take(
      "plays",
      (q) => q.withIndex("by_counted", (index) => index.eq("counted", undefined)),
      CATCH_UP_PLAYS,
    );

    const tracks = await Promise.all(
      [...new Set(plays.map((play) => play.trackId))].map(async (id) => store.get("tracks", id)),
    );

    const songs = new Map(
      tracks.flatMap((track) => (track === null ? [] : [[track._id, track] as const])),
    );

    const known = plays.flatMap((play) => {
      const track = songs.get(play.trackId);

      return track === undefined
        ? []
        : [
            {
              play,
              listened: {
                userId: play.userId,
                track,
                albumId: play.albumId,
                playedAt: play.playedAt,
              },
            },
          ];
    });

    const orphans = plays.filter((play) => !songs.has(play.trackId));

    const taken = affordable(
      store.meter,
      known.map(({ listened }) => listened),
      addCost(repeated(atBound.patch("plays"), orphans.length), SCHEDULING),
      atBound.patch("plays"),
      CALL_COST,
    );

    const counting = known.filter((_, index) => taken.has(index));

    await addPlays(
      store,
      counting.map(({ listened }) => listened),
    );

    await Promise.all(
      [...counting.map(({ play }) => play), ...orphans].map(async (play) =>
        store.setPlayCounted(play._id),
      ),
    );

    const progressed = counting.length + orphans.length > 0;
    const more = plays.length === CATCH_UP_PLAYS || counting.length < known.length;

    if (progressed && more) await ctx.scheduler.runAfter(0, internal.music.listening.catchUp, {});

    return null;
  },
});

/** The albums and artists a call deleted, whose listening stats `forget` deletes after it. */
export interface Gone {
  readonly albumIds: ReadonlyArray<Id<"albums">>;
  readonly artistIds: ReadonlyArray<Id<"artists">>;
}

/** Schedules deleting the listening stats of what a call deleted. */
export type Forget = (gone: Gone) => Promise<void>;

/** What scheduling `forget` for `gone` costs the call that deleted them. */
export const forgetCost = (gone: Gone): Cost =>
  gone.albumIds.length + gone.artistIds.length === 0
    ? NO_COST
    : cost(0, 1, 0, 64 * (gone.albumIds.length + gone.artistIds.length));

/** A `Forget` that schedules `forget` from `ctx`, and nothing for a call that deleted nothing. */
export const forgetFor =
  (ctx: Pick<MutationCtx, "scheduler">): Forget =>
  async (gone) => {
    if (gone.albumIds.length + gone.artistIds.length === 0) return;

    await ctx.scheduler.runAfter(0, internal.music.listening.forget, {
      albumIds: [...gone.albumIds],
      artistIds: [...gone.artistIds],
    });
  };

/**
 * Deletes up to `FORGET_ROWS` of the listening stats rows counting `subject`; answers whether it
 * may have more.
 */
const forgetOne = async (store: MusicStore, subject: Subject): Promise<boolean> => {
  switch (subject.table) {
    case "trackPlays": {
      const rows = await store.take(
        "trackPlays",
        (q) => q.withIndex("by_track", (index) => index.eq("trackId", subject.id)),
        FORGET_ROWS,
      );

      await Promise.all(rows.map(async (row) => store.deleteListening("trackPlays", row._id)));

      return rows.length === FORGET_ROWS;
    }

    case "albumPlays": {
      const rows = await store.take(
        "albumPlays",
        (q) => q.withIndex("by_album", (index) => index.eq("albumId", subject.id)),
        FORGET_ROWS,
      );

      await Promise.all(rows.map(async (row) => store.deleteListening("albumPlays", row._id)));

      return rows.length === FORGET_ROWS;
    }

    case "artistPlays": {
      const rows = await store.take(
        "artistPlays",
        (q) => q.withIndex("by_artist", (index) => index.eq("artistId", subject.id)),
        FORGET_ROWS,
      );

      await Promise.all(rows.map(async (row) => store.deleteListening("artistPlays", row._id)));

      return rows.length === FORGET_ROWS;
    }

    default: {
      const exhaustive: never = subject;

      return exhaustive;
    }
  }
};

/** One album or artist of a `forget` page at most: its stats rows, and an artist's artwork. */
const FORGET_MOST = sumCost([
  atBound.read("artistPlays", FORGET_ROWS),
  repeated(atBound.delete("artistPlays"), FORGET_ROWS),
  CLEANUP_MOST,
]);

/**
 * Deletes every person's listening stats rows of albums and artists that are gone, and the
 * artists' artwork layers, lookup rows, and queued lookups: up to 100 of them a page, as many as
 * the call's budget admits, and up to 20 stats rows each. It schedules the next page for the rest.
 * A row a play adds after its album or artist went is left: no read shows a row whose album or
 * artist is gone.
 */
export const forget = internalMutation({
  args: { albumIds: v.array(v.id("albums")), artistIds: v.array(v.id("artists")) },
  returns: v.null(),
  handler: async (ctx, { albumIds, artistIds }) => {
    const store = musicStore(ctx.db, meterFrom(forgetCost({ albumIds, artistIds })));

    const subjects: ReadonlyArray<Subject> = [
      ...albumIds.map((id): Subject => ({ table: "albumPlays", id })),
      ...artistIds.map((id): Subject => ({ table: "artistPlays", id })),
    ];

    const page = subjects.slice(0, FORGET_SUBJECTS);

    const more = await whileBudget(store.meter, CALL_COST, FORGET_MOST, page, async (subject) => {
      const stats = await forgetOne(store, subject);

      const artwork =
        subject.table === "artistPlays" && (await cleanupArtistArtwork(ctx, store, subject.id));

      return stats || artwork;
    });

    const left = [
      ...page.filter((_, index) => more[index] === true),
      ...subjects.slice(more.length),
    ];

    await forgetFor(ctx)({
      albumIds: left.flatMap((subject) => (subject.table === "albumPlays" ? [subject.id] : [])),
      artistIds: left.flatMap((subject) => (subject.table === "artistPlays" ? [subject.id] : [])),
    });

    return null;
  },
});

/** Listening stats rows of one song `clearTrackStats` deletes at most. */
export const TRACK_STATS_ROWS = FORGET_ROWS;

/** What `clearTrackStats` costs at most. */
export const TRACK_STATS_COST: Cost = sumCost([
  atBound.read("trackPlays", TRACK_STATS_ROWS),
  repeated(atBound.delete("trackPlays"), TRACK_STATS_ROWS),
]);

/**
 * Deletes up to `TRACK_STATS_ROWS` of every person's listening stats rows of a song, which a
 * purge does before it deletes the song; answers whether all are gone.
 */
export const clearTrackStats = async (store: MusicStore, trackId: Id<"tracks">): Promise<boolean> =>
  !(await forgetOne(store, { table: "trackPlays", id: trackId }));
