import { Option, Schema } from "effect";

import { api, internal } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import { inOrder } from "../../convex/core/lib/inOrder";
import { patchByHand, runFunction } from "../admin";
import type { Member } from "../devices";
import { newestScheduledRuns } from "../rows";
import type { CoreStack } from "../stack-env";

// SAFETY: a type predicate, not checked by the compiler. A Convex id is an opaque string, and the
// stack answered these through a validator of the id's table, which checks each again whenever a
// test sends it back.
const isTrackId = (value: unknown): value is Id<"tracks"> => Schema.is(Schema.String)(value);

// SAFETY: as `isTrackId`, for `albums` ids.
const isAlbumId = (value: unknown): value is Id<"albums"> => Schema.is(Schema.String)(value);

// SAFETY: as `isTrackId`, for `artists` ids.
const isArtistId = (value: unknown): value is Id<"artists"> => Schema.is(Schema.String)(value);

const TrackId = Schema.declare(isTrackId);

const AlbumId = Schema.declare(isAlbumId);

const ArtistId = Schema.declare(isArtistId);

const Tally = { count: Schema.Finite, lastPlayedAt: Schema.Finite, rank: Schema.Finite };

const Listening = Schema.Struct({
  tracks: Schema.Array(Schema.Struct({ id: TrackId, ...Tally })),
  albums: Schema.Array(Schema.Struct({ id: AlbumId, ...Tally })),
  artists: Schema.Array(Schema.Struct({ id: ArtistId, ...Tally })),
  plays: Schema.Finite,
  uncounted: Schema.Finite,
});

/** One stats row of any table as the probe reads it. */
export interface StatsRow {
  readonly id: string;
  readonly count: number;
  readonly lastPlayedAt: number;
  readonly rank: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** `n` days in milliseconds. */
export const days = (n: number): number => n * DAY_MS;

/** The most plays `music.play.reportOffline` takes at once. */
export const OFFLINE_PLAYS_MAX = 500;

/** A play to send: a song, and how long before sending it started. */
export interface Ago {
  readonly trackId: Id<"tracks">;
  readonly agoMs: number;
}

/** `count` plays of a song, a minute apart, the latest `agoMs` before sending. */
export const playsOf = (trackId: Id<"tracks">, count: number, agoMs = 0): ReadonlyArray<Ago> =>
  Array.from({ length: count }, (_, n) => ({ trackId, agoMs: agoMs + n * 60_000 }));

/** Plays as `music.play.reportOffline` takes them, sent at `sentAt`. */
export const offline = (plays: ReadonlyArray<Ago>, sentAt: number) =>
  plays.map((play) => ({ trackId: play.trackId, playedAt: sentAt - play.agoMs }));

/**
 * Sends `plays` as a device back online would, 500 at a time, so each lands its `agoMs` before
 * now by the server's clock; answers how many it recorded.
 */
export const playedAgo = async (who: Member, plays: ReadonlyArray<Ago>): Promise<number> => {
  const sentAt = Date.now();

  const chunks = Array.from({ length: Math.ceil(plays.length / OFFLINE_PLAYS_MAX) }, (_, n) =>
    plays.slice(n * OFFLINE_PLAYS_MAX, (n + 1) * OFFLINE_PLAYS_MAX),
  );

  const recorded = await inOrder(
    chunks,
    async (chunk) =>
      (
        await who.signedIn.client.mutation(api.music.play.reportOffline, {
          plays: offline(chunk, sentAt),
          sentAt,
        })
      ).recorded,
  );

  return recorded.reduce((sum, count) => sum + count, 0);
};

/** A person's listening stats rows, and how many of their plays are stored and not counted. */
export const listeningOf = (stack: CoreStack, userId: Id<"users">) =>
  runFunction(stack, internal.music.probe.listeningOf, { userId }, Listening);

/** How many stats rows, every person's, count these songs, albums, and artists. */
export const statsLeft = (
  stack: CoreStack,
  ids: {
    readonly trackIds: ReadonlyArray<Id<"tracks">>;
    readonly albumIds: ReadonlyArray<Id<"albums">>;
    readonly artistIds: ReadonlyArray<Id<"artists">>;
  },
) =>
  runFunction(
    stack,
    internal.music.probe.statsLeft,
    { trackIds: [...ids.trackIds], albumIds: [...ids.albumIds], artistIds: [...ids.artistIds] },
    Schema.Finite,
  );

/** Stores plays as a release before the stats did, uncounted, and schedules no catch-up. */
export const storeUncounted = (
  stack: CoreStack,
  userId: Id<"users">,
  plays: ReadonlyArray<{ readonly trackId: Id<"tracks">; readonly playedAt: number }>,
) =>
  runFunction(
    stack,
    internal.music.probe.uncountedPlays,
    { userId, plays: [...plays] },
    Schema.Null,
  );

/** Runs one catch-up page, as the cron or a call that could not count its plays starts it. */
export const catchUpPage = (stack: CoreStack) =>
  runFunction(stack, internal.music.listening.catchUp, {}, Schema.Null);

const ScheduledRun = Schema.fromJsonString(
  Schema.Struct({ name: Schema.String, _creationTime: Schema.Finite }),
);

/**
 * How many catch-up pages a call or another page scheduled at `since` or after. The cron's runs
 * are not scheduled functions, so they never count here.
 */
export const catchUpsScheduledSince = (since: number): number =>
  newestScheduledRuns(500)
    .map((line) => Schema.decodeOption(ScheduledRun)(line))
    .filter(
      (run) =>
        Option.isSome(run) &&
        run.value.name.endsWith(":catchUp") &&
        run.value._creationTime >= since,
    ).length;

/** The albums and artists of a library's songs on disk, up to 500 songs. */
export const catalogOf = (stack: CoreStack, libraryId: Id<"libraries">) =>
  runFunction(
    stack,
    internal.music.probe.rows,
    { libraryId, cursor: null },
    Schema.Struct({
      rows: Schema.Finite,
      present: Schema.Finite,
      durationMs: Schema.Finite,
      albumIds: Schema.Array(AlbumId),
      artistIds: Schema.Array(ArtistId),
      continueCursor: Schema.String,
      isDone: Schema.Boolean,
    }),
  );

/** Moves an album's add time `ago` before now, as if a scan had found it then. */
export const addedAgo = (stack: CoreStack, albumId: Id<"albums">, ago: number): Promise<void> =>
  patchByHand(stack, "albums", [albumId], { addedAt: Date.now() - ago });

/** The day `music.library.mix` takes, `offset` days from today, UTC. */
export const dayOf = (offset = 0): string =>
  new Date(Date.now() + days(offset)).toISOString().slice(0, 10);
