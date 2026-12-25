import { artistLookupKeyOf, canLookUpArtist } from "@lar-media/contracts/artist-artwork";
import { v } from "convex/values";
import type { Infer } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { leaseAnswer, withJobLease } from "../core/jobs/held";
import type { LeaseAnswer } from "../core/jobs/held";
import { kindDef } from "../core/jobs/kinds";
import type { PayloadOf } from "../core/jobs/kinds";
import type { Finish } from "../core/jobs/machine";
import { lease } from "../core/jobs/model";
import { applyEvent, insertJob, queuedCount } from "../core/jobs/store";
import type { JobCtx } from "../core/jobs/store";
import { inOrder } from "../core/lib/inOrder";
import { sha256Hex } from "../core/lib/secrets";
import { serverMutation } from "../core/lib/serverFacing";
import { reachOf } from "../core/permissions/grants";
import type { ItemGate } from "../core/permissions/grants";
import { SERVER, can, principalOf } from "../core/permissions/policy";
import { callBudget } from "../movies/reads";
import { nullable } from "../movies/validators";
import { walkMusicLibrariesFrom } from "./access";
import {
  ARTIST_ARTWORK_LAYERS_MAX,
  artistLayers,
  cancelQueuedRetries,
  recomputeArtistArtwork,
} from "./artistArtwork";
import { CALL_COST, NO_COST, cost, meterFrom, repeated, sumCost, whileBudget } from "./budget";
import { artistArtworkStatus, artistArtworkTry } from "./validators";
import type {
  ArtistArtworkFound,
  ArtistArtworkSlot,
  ArtistArtworkStatus,
  ArtistArtworkTry,
} from "./validators";
import { atBound, musicStore } from "./write";
import type { MusicStore } from "./write";

/** A `music.artistArtwork` job's payload. */
export type ArtistArtworkLookup = PayloadOf<"music.artistArtwork">;

/** How long a miss or partial result stands before an automatic request looks up again. */
const MISS_RETRY_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * How long a lookup a provider's trouble left short waits before its next try, by prior strike
 * count. Only that artist waits: the media server holds back a provider in trouble by itself, and
 * the others still answer for the next artist.
 */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000] as const;

/** Artists one backfill step reads. */
const BACKFILL_PAGE = 50;

/** Bounded lookahead kept ahead of the worker by backfill steps. */
const BACKFILL_AHEAD = 25;

const BACKFILL_WAIT_MS = 2000;

const BACKFILL_WAIT_MAX_MS = 60_000;

const MAX_LOOKUP_ALBUMS = 20;

const MAX_LOOKUP_TRACKS = 30;

/** Resolved settings for remote artist artwork lookups. */
export interface ArtistArtworkSettings {
  readonly remote: boolean;
  readonly audioDbApiKey: string | null;
  readonly fanartApiKey: string | null;
  /** When a key last changed, or 0. */
  readonly keysChangedAt: number;
}

/** Reads the singleton `artistArtworkSettings` row, defaulting to remote enabled with no keys. */
export const artistArtworkSettingsOf = async (
  db: DatabaseReader,
): Promise<ArtistArtworkSettings> => {
  const row = await db.query("artistArtworkSettings").first();

  return {
    remote: row?.remote ?? true,
    audioDbApiKey: row?.audioDbApiKey ?? null,
    fanartApiKey: row?.fanartApiKey ?? null,
    keysChangedAt: row?.keysChangedAt ?? 0,
  };
};

/** Whether remote artist artwork lookups are enabled: on unless an admin turned them off. */
export const remoteArtistArtworkOn = async (db: DatabaseReader): Promise<boolean> =>
  (await artistArtworkSettingsOf(db)).remote;

const distinctUpTo = (values: ReadonlyArray<string>, limit: number): Array<string> => {
  const seen = new Set<string>();
  const kept: Array<string> = [];

  for (const raw of values) {
    const trimmed = raw.trim();

    if (trimmed.length === 0) continue;

    const key = trimmed.toLowerCase();

    if (!seen.has(key)) {
      seen.add(key);
      kept.push(trimmed);

      if (kept.length >= limit) break;
    }
  }

  return kept;
};

/** Catalog context and deterministic revision computed for one artist. */
export interface ArtistLookupContext {
  readonly artistName: string;
  readonly albums: Array<string>;
  readonly tracks: Array<string>;
  readonly revision: string;
}

/**
 * Builds the remote lookup target context and SHA-256 revision for `artist`, or null when the
 * artist name is not eligible (`canLookUpArtist`). Reads up to 20 albums and 30 tracks from both
 * credited links and legacy rows (`TARGET_MOST`).
 */
export const lookupTargetOf = async (
  store: MusicStore,
  artist: Doc<"artists">,
): Promise<ArtistLookupContext | null> => {
  if (!canLookUpArtist(artist.name)) return null;

  const [albumLinks, legacyAlbums, trackLinks, legacyTracks] = await Promise.all([
    store.take(
      "albumArtists",
      (q) =>
        q.withIndex("by_artist_year", (index) => index.eq("artistId", artist._id)).order("desc"),
      MAX_LOOKUP_ALBUMS,
    ),
    store.take(
      "albums",
      (q) =>
        q
          .withIndex("by_artist_year", (index) =>
            index.eq("artistId", artist._id).eq("artistKey", undefined),
          )
          .order("desc"),
      MAX_LOOKUP_ALBUMS,
    ),
    store.take(
      "trackArtists",
      (q) => q.withIndex("by_artist_title", (index) => index.eq("artistId", artist._id)),
      MAX_LOOKUP_TRACKS,
    ),
    store.take(
      "tracks",
      (q) =>
        q.withIndex("by_artist", (index) =>
          index.eq("artistId", artist._id).eq("tagsReader", undefined),
        ),
      MAX_LOOKUP_TRACKS,
    ),
  ]);

  const [linkedAlbums, linkedTracks] = await Promise.all([
    Promise.all(albumLinks.map(async (link) => store.get("albums", link.albumId))),
    Promise.all(trackLinks.map(async (link) => store.get("tracks", link.trackId))),
  ]);

  const albums = distinctUpTo(
    [...linkedAlbums, ...legacyAlbums].flatMap((album) =>
      album !== null && album.trackCount > 0 ? [album.title] : [],
    ),
    MAX_LOOKUP_ALBUMS,
  );

  const tracks = distinctUpTo(
    [...linkedTracks, ...legacyTracks].flatMap((track) =>
      track !== null && !track.missing ? [track.title] : [],
    ),
    MAX_LOOKUP_TRACKS,
  );

  const revision = await sha256Hex(artistLookupKeyOf(artist.name, albums, tracks));

  return { artistName: artist.name, albums, tracks, revision };
};

/** A slot needs remote lookup when it has neither a `manual` override nor a local `sidecar`. */
const slotNeedsRemote = (
  layers: ReadonlyArray<Doc<"artistArtwork">>,
  slot: ArtistArtworkSlot,
): boolean =>
  !layers.some(
    (layer) => layer.slot === slot && (layer.source === "manual" || layer.source === "sidecar"),
  );

/**
 * Whether the lookup `job` still has `slot` to fill: no manual or sidecar layer covers it, and none
 * of the job's tries found an image. A remote image older than the job is one it may replace.
 */
const slotIsOpen = (
  layers: ReadonlyArray<Doc<"artistArtwork">>,
  slot: ArtistArtworkSlot,
  job: Pick<Doc<"jobs">, "_creationTime">,
): boolean =>
  slotNeedsRemote(layers, slot) &&
  !layers.some((layer) => layer.slot === slot && layer.updatedAt >= job._creationTime);

const lookupStands = (
  row: Doc<"artistArtworkLookups"> | null,
  revision: string,
  keysChangedAt: number,
): boolean =>
  row !== null &&
  row.revision === revision &&
  (row.status === "found" ||
    (row.checkedAt > keysChangedAt && Date.now() < row.checkedAt + MISS_RETRY_MS));

/**
 * Enqueues a `music.artistArtwork` job for `artist` when eligible: lookups are on, the artist has
 * visible catalog items, at least one slot lacks both manual and sidecar layers, the artist name is
 * lookable, and either `force` is true or no standing lookup exists for the current revision.
 * `force` also takes the place of a queued retry. Answers whether a lookup job was queued (or
 * already active for this revision).
 */
export const enqueueArtistArtwork = async (
  ctx: JobCtx,
  store: MusicStore,
  artist: Doc<"artists">,
  settings: ArtistArtworkSettings,
  { force = false }: { readonly force?: boolean } = {},
): Promise<boolean> => {
  if (!settings.remote) return false;

  if (artist.albumCount <= 0 && (artist.trackCount ?? 0) <= 0) return false;

  const layers = await artistLayers(store, artist._id);

  if (!slotNeedsRemote(layers, "portrait") && !slotNeedsRemote(layers, "cover")) return false;

  const target = await lookupTargetOf(store, artist);

  if (target === null) return false;

  if (force) await cancelQueuedRetries(ctx, store, artist._id);
  else {
    const row = await store.first("artistArtworkLookups", (q) =>
      q.withIndex("by_artist", (index) => index.eq("artistId", artist._id)),
    );

    if (lookupStands(row, target.revision, settings.keysChangedAt)) return false;
  }

  await insertJob(ctx, {
    kind: "music.artistArtwork",
    artistId: artist._id,
    revision: target.revision,
  });

  return true;
};

/** What `lookupTargetOf` reads at most: each link's album or song is a read of its own. */
const TARGET_MOST = sumCost([
  atBound.read("albumArtists", MAX_LOOKUP_ALBUMS),
  repeated(atBound.read("albums"), MAX_LOOKUP_ALBUMS),
  atBound.read("albums", MAX_LOOKUP_ALBUMS),
  atBound.read("trackArtists", MAX_LOOKUP_TRACKS),
  repeated(atBound.read("tracks"), MAX_LOOKUP_TRACKS),
  atBound.read("tracks", MAX_LOOKUP_TRACKS),
]);

/**
 * One artist's step of `backfill` at worst: its layers, lookup row, and target, and the enqueue,
 * which reads the kind's row and two dedupe entries and inserts the job and reads it back.
 */
const REQUEST_MOST = sumCost([
  atBound.read("artistArtwork", ARTIST_ARTWORK_LAYERS_MAX),
  atBound.read("artistArtworkLookups"),
  TARGET_MOST,
  cost(4, 2, 16 * 1024, 8 * 1024),
]);

/**
 * Walks `libraryIds` in artist key order, a bounded page per step, queuing `music.artistArtwork`
 * jobs while keeping fewer than `BACKFILL_AHEAD` waiting. Stops when remote lookups are off.
 */
export const backfill = internalMutation({
  args: {
    libraryIds: v.array(v.id("libraries")),
    after: v.union(v.string(), v.null()),
    waits: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, { libraryIds, after, waits = 0 }) => {
    const [libraryId, ...later] = libraryIds;

    const settings = await artistArtworkSettingsOf(ctx.db);

    if (libraryId === undefined || !settings.remote) return null;

    const room =
      BACKFILL_AHEAD - 1 - (await queuedCount(ctx.db, "music.artistArtwork", BACKFILL_AHEAD));

    if (room <= 0) {
      const wait = Math.min(BACKFILL_WAIT_MS * 2 ** waits, BACKFILL_WAIT_MAX_MS);

      await ctx.scheduler.runAfter(wait, internal.music.artistArtworkLookups.backfill, {
        libraryIds,
        after,
        waits: waits + 1,
      });

      return null;
    }

    const store = musicStore(ctx.db, meterFrom(NO_COST));

    const page = await store.take(
      "artists",
      (q) =>
        q.withIndex("by_library_key", (index) =>
          after === null
            ? index.eq("libraryId", libraryId)
            : index.eq("libraryId", libraryId).gt("key", after),
        ),
      BACKFILL_PAGE,
    );

    let queued = 0;

    const went = await whileBudget(store.meter, CALL_COST, REQUEST_MOST, page, async (artist) => {
      if (queued >= room) return false;

      if (await enqueueArtistArtwork(ctx, store, artist, settings)) queued += 1;

      return true;
    });

    const stop = went.indexOf(false);
    const done = stop === -1 ? went : went.slice(0, stop);
    const last = page[done.length - 1];

    const next =
      done.length === page.length && page.length < BACKFILL_PAGE
        ? { libraryIds: later, after: null }
        : { libraryIds, after: last?.key ?? after };

    if (next.libraryIds.length > 0) {
      await ctx.scheduler.runAfter(0, internal.music.artistArtworkLookups.backfill, next);
    }

    return null;
  },
});

/** Queues the artist artwork backfill for the music libraries `gates` found. */
export const startBackfill = async (
  ctx: JobCtx,
  gates: ReadonlyArray<Pick<ItemGate, "library">>,
): Promise<void> => {
  if (gates.length === 0) return;

  await ctx.scheduler.runAfter(0, internal.music.artistArtworkLookups.backfill, {
    libraryIds: gates.map((gate) => gate.library._id),
    after: null,
  });
};

/** Schedules `discover` from `cursor` for an admin's remaining music libraries. */
export const discoverMore = async (
  ctx: JobCtx,
  userId: Id<"users">,
  cursor: string | null,
): Promise<void> => {
  await ctx.scheduler.runAfter(0, internal.music.artistArtworkLookups.discover, {
    userId,
    cursor,
  });
};

/** Continues discovering an admin's music libraries to backfill remote artist artwork. */
export const discover = internalMutation({
  args: { userId: v.id("users"), cursor: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { userId, cursor }) => {
    const user = await ctx.db.get(userId);

    if (user === null || !(await remoteArtistArtworkOn(ctx.db))) return null;

    const principal = principalOf(user);

    if (!can(principal, "configureArtistArtwork", SERVER).allowed) return null;

    const reach = await reachOf(ctx.db, principal);
    const walked = await walkMusicLibrariesFrom(ctx.db, reach, callBudget(reach), cursor);

    await startBackfill(ctx, walked.gates);

    if (!walked.complete && (walked.gates.length > 0 || walked.cursor !== cursor)) {
      await discoverMore(ctx, userId, walked.cursor);
    }

    return null;
  },
});

const artistArtworkTarget = v.object({
  artistId: v.id("artists"),
  artistName: v.string(),
  albums: v.array(v.string()),
  tracks: v.array(v.string()),
  needsPortrait: v.boolean(),
  needsCover: v.boolean(),
  audioDbApiKey: nullable(v.string()),
  fanartApiKey: nullable(v.string()),
});

const nextStep = v.union(
  v.object({ next: v.literal("ask"), target: artistArtworkTarget }),
  v.object({ next: v.union(v.literal("off"), v.literal("stale"), v.literal("satisfied")) }),
);

type NextAnswer = LeaseAnswer<Infer<typeof nextStep>>;

const STALE_MESSAGE = "The artist is gone or its catalog changed since this lookup was requested";

const OFF_MESSAGE = "Remote artist artwork lookups are off";

const SATISFIED_MESSAGE = "The artist already has a portrait and a cover";

/**
 * Lease-checked check before the media server makes outbound provider requests for an artist
 * artwork lookup. Returns the lookup target (including optional provider API keys and which slots
 * need remote artwork), or finishes/defers the job when stale, turned off, or already satisfied.
 */
export const proceed = serverMutation({
  args: { lease },
  returns: leaseAnswer(nextStep),
  handler: (ctx, { lease: held }) =>
    withJobLease(ctx, ["music.artistArtwork"], held, async (job): Promise<NextAnswer> => {
      const running = await ctx.db.get("jobs", job.jobId);

      if (running?.status !== "running") {
        throw new Error(`The lookup ${job.jobId} this lease checked is not running`);
      }

      const end = async (
        next: "off" | "stale" | "satisfied",
        finish: Finish,
      ): Promise<NextAnswer> => {
        const step = await applyEvent(ctx, running, { type: "finish", lease: held, finish });

        if (!step.ok) {
          throw new Error(`The held lookup ${job.jobId} refused its end: ${step.refused}`);
        }

        return { outcome: "held", value: { next } };
      };

      const artist = await ctx.db.get("artists", job.payload.artistId);
      const store = musicStore(ctx.db, meterFrom(NO_COST));
      const context = artist === null ? null : await lookupTargetOf(store, artist);

      if (artist === null || context === null || context.revision !== job.payload.revision) {
        return end("stale", { outcome: "succeeded", message: STALE_MESSAGE });
      }

      const settings = await artistArtworkSettingsOf(ctx.db);

      if (!settings.remote) {
        return end("off", { outcome: "deferred", error: OFF_MESSAGE, pauseMs: 0 });
      }

      const layers = await artistLayers(store, artist._id);

      const needsPortrait = slotIsOpen(layers, "portrait", running);
      const needsCover = slotIsOpen(layers, "cover", running);

      if (!needsPortrait && !needsCover) {
        return end("satisfied", { outcome: "succeeded", message: SATISFIED_MESSAGE });
      }

      return {
        outcome: "held",
        value: {
          next: "ask",
          target: {
            artistId: artist._id,
            artistName: context.artistName,
            albums: context.albums,
            tracks: context.tracks,
            needsPortrait,
            needsCover,
            audioDbApiKey: settings.audioDbApiKey,
            fanartApiKey: settings.fanartApiKey,
          },
        },
      };
    }),
});

const settled = v.object({
  saved: v.union(
    artistArtworkStatus,
    v.literal("stale"),
    v.literal("retrying"),
    v.literal("unavailable"),
  ),
  released: v.array(v.string()),
});

const SAVED_MESSAGES: Readonly<Record<ArtistArtworkStatus, string>> = {
  found: "Found remote artist artwork",
  partial: "Found partial remote artist artwork",
  miss: "No remote artist artwork found",
};

interface Ended {
  readonly saved: Infer<typeof settled>["saved"];
  readonly released: ReadonlyArray<string>;
  readonly finish: Finish;
}

/**
 * Saves the images a try found as `artist`'s `remote` layers, leaving a slot it found nothing for
 * as it is, and recomputes the artist. Answers the hashes it replaced.
 */
const saveRemoteLayers = async (
  store: MusicStore,
  artist: Doc<"artists">,
  found: ArtistArtworkFound,
): Promise<ReadonlyArray<string>> => {
  const released = await inOrder(["portrait", "cover"] as const, async (slot) => {
    const image = found[slot];

    return image === null
      ? []
      : store.upsertArtistArtworkLayer({
          artistId: artist._id,
          libraryId: artist.libraryId,
          slot,
          source: "remote",
          artHash: image.hash,
          provider: image.provider,
          updatedAt: Date.now(),
        });
  });

  await recomputeArtistArtwork(store, artist._id);

  return [...new Set(released.flat())];
};

/**
 * What the try `running` holds stores, and how its job ends. Images it found are saved
 * whatever its outcome, but only an answer or a last strike on unreadable data writes the lookup
 * row, so a slot a provider's trouble left open is tried again, and one every try found a provider
 * down for is looked up at the next request.
 */
const endOf = async (
  store: MusicStore,
  lookup: ArtistArtworkLookup,
  result: ArtistArtworkTry,
  running: Extract<Doc<"jobs">, { status: "running" }>,
): Promise<Ended> => {
  const artist = await store.get("artists", lookup.artistId);
  const current = artist === null ? null : await lookupTargetOf(store, artist);

  if (artist === null || current === null || current.revision !== lookup.revision) {
    return {
      saved: "stale",
      released: [],
      finish: { outcome: "succeeded", message: STALE_MESSAGE },
    };
  }

  const released = await saveRemoteLayers(store, artist, result.found);

  // Dated from the claim, so a miss found with a key that changed meanwhile doesn't stand.
  const remember = (status: ArtistArtworkStatus): Promise<void> =>
    store.writeArtistArtworkLookup(artist._id, artist.libraryId, {
      revision: lookup.revision,
      checkedAt: running.claimedAt,
      status,
    });

  const layers = await artistLayers(store, artist._id);
  const kept = layers.some((layer) => layer.source === "remote") ? "partial" : "miss";
  const open = slotIsOpen(layers, "portrait", running) || slotIsOpen(layers, "cover", running);

  // With both slots filled, another provider made up for any trouble.
  if (!open || result.outcome === "answered") {
    const status = open ? kept : "found";

    await remember(status);

    return {
      saved: status,
      released,
      finish: { outcome: "succeeded", message: SAVED_MESSAGES[status] },
    };
  }

  const { error } = result;
  const pauseMs = result.outcome === "unavailable" ? result.pauseMs : 0;
  const delay = RETRY_DELAYS_MS[running.strikes];

  if (running.strikes + 1 < kindDef("music.artistArtwork").maxStrikes && delay !== undefined) {
    return {
      saved: "retrying",
      released,
      finish: { outcome: "failed", error, retry: true, retryInMs: Math.max(delay, pauseMs) },
    };
  }

  const finish: Finish = { outcome: "failed", error, retry: false };

  if (result.outcome === "unavailable") return { saved: "unavailable", released, finish };

  await remember(kept);

  return { saved: kept, released, finish };
};

/**
 * Lease-checked settle for a remote artist artwork lookup: saves `remote` layers without ever
 * overwriting `manual` or `sidecar` layers, updates `artistArtworkLookups`, retries what a
 * provider's trouble left open, and returns released ArtStore hashes.
 */
export const settle = serverMutation({
  args: { lease, result: artistArtworkTry },
  returns: leaseAnswer(settled),
  handler: (ctx, { lease: held, result }) =>
    withJobLease(ctx, ["music.artistArtwork"], held, async (job) => {
      const running = await ctx.db.get("jobs", job.jobId);

      if (running?.status !== "running") {
        throw new Error(`The lookup ${job.jobId} this lease checked is not running`);
      }

      const store = musicStore(ctx.db, meterFrom(NO_COST));
      const ended = await endOf(store, job.payload, result, running);

      const step = await applyEvent(ctx, running, {
        type: "finish",
        lease: held,
        finish: ended.finish,
      });

      if (!step.ok) {
        throw new Error(`The held lookup ${job.jobId} refused its end: ${step.refused}`);
      }

      return {
        outcome: "held" as const,
        value: { saved: ended.saved, released: [...ended.released] },
      };
    }),
});
