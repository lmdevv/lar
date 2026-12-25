import { v } from "convex/values";

import type { Doc, Id } from "../_generated/dataModel";
import { applyEvent } from "../core/jobs/store";
import type { JobCtx } from "../core/jobs/store";
import { fail } from "../core/lib/errors";
import { inOrder } from "../core/lib/inOrder";
import { serverMutation, serverQuery } from "../core/lib/serverFacing";
import { levelOn, reachOf } from "../core/permissions/grants";
import { can, isActiveHouseholdPerson, principalOf, resourceOf } from "../core/permissions/policy";
import { NO_COST, cost, meterFrom, repeated, sumCost } from "./budget";
import type { Cost } from "./budget";
import { artistArtworkSlot } from "./validators";
import type { ArtistArtworkSlot } from "./validators";
import { LYRICS_ROWS_READ, atBound, musicStore } from "./write";
import type { MusicStore } from "./write";

/** Maximum `artistArtwork` rows read for one artist (2 slots x 3 sources + headroom for cleanup). */
export const ARTIST_ARTWORK_LAYERS_MAX = 12;

/** Jobs of one artist and status one step reads and cancels at most. */
const ARTIST_JOBS_MAX = 8;

/** Where an artist's image comes from, the first a slot has winning. */
const SOURCES = ["manual", "sidecar", "remote"] as const;

const winnerOf = (
  layers: ReadonlyArray<Doc<"artistArtwork">>,
  slot: ArtistArtworkSlot,
): Doc<"artistArtwork"> | undefined =>
  SOURCES.flatMap(
    (source) => layers.find((layer) => layer.slot === slot && layer.source === source) ?? [],
  )[0];

/** Every artwork layer of an artist, both slots. */
export const artistLayers = (
  store: MusicStore,
  artistId: Id<"artists">,
): Promise<ReadonlyArray<Doc<"artistArtwork">>> =>
  store.take(
    "artistArtwork",
    (q) => q.withIndex("by_artist", (index) => index.eq("artistId", artistId)),
    ARTIST_ARTWORK_LAYERS_MAX,
  );

/**
 * Recomputes `artists.portraitHash/portraitSource/coverHash/coverSource` from the artist's
 * `artistArtwork` rows using `manual > sidecar > remote` precedence. Patches the artist row only
 * when at least one resolved field changes.
 */
export const recomputeArtistArtwork = async (
  store: MusicStore,
  artistId: Id<"artists">,
): Promise<void> => {
  const artist = await store.get("artists", artistId);

  if (artist === null) return;

  const layers = await artistLayers(store, artistId);

  const portrait = winnerOf(layers, "portrait");
  const cover = winnerOf(layers, "cover");

  const resolved = {
    portraitHash: portrait?.artHash ?? null,
    portraitSource: portrait?.source ?? null,
    coverHash: cover?.artHash ?? null,
    coverSource: cover?.source ?? null,
  };

  const unchanged =
    (artist.portraitHash ?? null) === resolved.portraitHash &&
    (artist.portraitSource ?? null) === resolved.portraitSource &&
    (artist.coverHash ?? null) === resolved.coverHash &&
    (artist.coverSource ?? null) === resolved.coverSource;

  if (!unchanged) await store.setArtistResolvedArtwork(artistId, resolved);
};

const artistJobs = (ctx: JobCtx, artistId: Id<"artists">, status: "queued" | "running") =>
  ctx.db
    .query("jobs")
    .withIndex("by_artist_status", (q) => q.eq("payload.artistId", artistId).eq("status", status))
    .take(ARTIST_JOBS_MAX);

/** The bound of a `music.artistArtwork` job: two ids, a revision, and its messages. */
const JOB_BYTES = 8 * 1024;

/** Canceling `jobs` jobs: each rewritten, and the kind's row read and written for each. */
const cancelCost = (jobs: number): Cost =>
  cost(2 * jobs, 2 * jobs, 2 * jobs * JOB_BYTES, 2 * jobs * JOB_BYTES);

const cancelJobs = async (
  ctx: JobCtx,
  store: MusicStore,
  jobs: ReadonlyArray<Doc<"jobs">>,
): Promise<void> => {
  await inOrder(jobs, (job) => applyEvent(ctx, job, { type: "cancel", attempt: null }));
  store.meter.charge(cancelCost(jobs.length));
};

/**
 * Cancels an artist's queued retries, which hold the dedupe key for up to two hours and skip the
 * slots an earlier try filled. A first try stays: it reads the artist's slots when it is claimed.
 */
export const cancelQueuedRetries = async (
  ctx: JobCtx,
  store: MusicStore,
  artistId: Id<"artists">,
): Promise<void> => {
  const queued = await artistJobs(ctx, artistId, "queued");

  store.meter.charge(cost(1, 0, queued.length * JOB_BYTES));
  await cancelJobs(
    ctx,
    store,
    queued.filter((job) => job.strikes > 0),
  );
};

const LOOKUP_DELETE_MOST = sumCost([
  atBound.read("artistArtworkLookups", LYRICS_ROWS_READ),
  repeated(atBound.delete("artistArtworkLookups"), LYRICS_ROWS_READ),
]);

/** What `cleanupArtistArtwork` costs at most. */
export const CLEANUP_MOST = sumCost([
  atBound.read("artistArtwork", ARTIST_ARTWORK_LAYERS_MAX),
  repeated(atBound.delete("artistArtwork"), ARTIST_ARTWORK_LAYERS_MAX),
  LOOKUP_DELETE_MOST,
  cost(1, 0, ARTIST_JOBS_MAX * JOB_BYTES),
  cancelCost(ARTIST_JOBS_MAX),
]);

/**
 * Deletes the artwork layers and lookup row of an artist that is gone, and cancels its queued
 * lookups; a running one ends as stale at its next `proceed` or `settle`. The hourly sweep deletes
 * the files, since `music/art:inUse` and `hashes` list a layer's hash only while its row exists.
 * Answers whether more may be left.
 */
export const cleanupArtistArtwork = async (
  ctx: JobCtx,
  store: MusicStore,
  artistId: Id<"artists">,
): Promise<boolean> => {
  const layers = await artistLayers(store, artistId);

  await Promise.all(layers.map(async (layer) => store.deleteArtistArtworkLayer(layer._id)));
  await store.deleteArtistArtworkLookup(artistId);

  const queued = await artistJobs(ctx, artistId, "queued");

  store.meter.charge(cost(1, 0, queued.length * JOB_BYTES));
  await cancelJobs(ctx, store, queued);

  return layers.length === ARTIST_ARTWORK_LAYERS_MAX || queued.length === ARTIST_JOBS_MAX;
};

/** What `dropArtistLayer` costs at most. */
export const DROP_LAYER_MOST = sumCost([
  atBound.read("artistArtwork", LYRICS_ROWS_READ),
  repeated(atBound.delete("artistArtwork"), LYRICS_ROWS_READ),
  atBound.read("artistArtwork", ARTIST_ARTWORK_LAYERS_MAX),
  LOOKUP_DELETE_MOST,
  cost(2, 0, 2 * ARTIST_JOBS_MAX * JOB_BYTES),
  cancelCost(2 * ARTIST_JOBS_MAX),
]);

/**
 * Deletes an artist's `manual` or `sidecar` layer of `slot` and answers its hashes, for the caller
 * to recompute the artist after. A lookup counts a slot such a layer covers as found, so once the
 * slot has no layer left the lookup row goes and the next request looks the artist up again. A
 * running lookup may have skipped the slot, so it is canceled, and so is a queued retry.
 */
export const dropArtistLayer = async (
  ctx: JobCtx,
  store: MusicStore,
  artistId: Id<"artists">,
  slot: ArtistArtworkSlot,
  source: "manual" | "sidecar",
): Promise<ReadonlyArray<string>> => {
  const dropped = await store.take(
    "artistArtwork",
    (q) =>
      q.withIndex("by_artist", (index) =>
        index.eq("artistId", artistId).eq("slot", slot).eq("source", source),
      ),
    LYRICS_ROWS_READ,
  );

  if (dropped.length === 0) return [];

  await inOrder(dropped, (layer) => store.deleteArtistArtworkLayer(layer._id));

  const left = await artistLayers(store, artistId);

  if (!left.some((layer) => layer.slot === slot)) {
    await store.deleteArtistArtworkLookup(artistId);

    const running = await artistJobs(ctx, artistId, "running");

    store.meter.charge(cost(1, 0, running.length * JOB_BYTES));
    await cancelJobs(ctx, store, running);
    await cancelQueuedRetries(ctx, store, artistId);
  }

  return dropped.map((layer) => layer.artHash);
};

/**
 * Makes `hash` an artist's manual artwork of `slot` and recomputes the artist. Answers the hashes
 * it replaced.
 */
export const pinArtistArtwork = async (
  store: MusicStore,
  artist: Doc<"artists">,
  slot: ArtistArtworkSlot,
  artHash: string,
): Promise<{ released: Array<string> }> => {
  const released = await store.upsertArtistArtworkLayer({
    artistId: artist._id,
    libraryId: artist.libraryId,
    slot,
    source: "manual",
    artHash,
    updatedAt: Date.now(),
  });

  await recomputeArtistArtwork(store, artist._id);

  return { released: [...released] };
};

/**
 * Whether `userId` may manage the music library holding `artistId`, checked by the media server's
 * upload route before writing image bytes to ArtStore.
 */
export const canManage = serverQuery({
  args: { userId: v.id("users"), artistId: v.id("artists") },
  returns: v.object({ allowed: v.boolean() }),
  handler: async (ctx, { userId, artistId }) => {
    const user = await ctx.db.get(userId);

    if (!isActiveHouseholdPerson(user)) return { allowed: false };

    const artist = await ctx.db.get(artistId);

    if (artist === null) return { allowed: false };

    const library = await ctx.db.get(artist.libraryId);

    if (library === null || library.kind !== "music") return { allowed: false };

    const principal = principalOf(user);
    const reach = await reachOf(ctx.db, principal);
    const level = await levelOn(ctx.db, reach, { type: "library", id: library._id });

    return { allowed: can(principal, "manage", resourceOf("library", library, level)).allowed };
  },
});

/**
 * Pins an upload the media server validated and just stored, so no row uses its hash yet, unlike
 * `music.artists.setArtworkOverride`.
 */
export const setOverride = serverMutation({
  args: { artistId: v.id("artists"), slot: artistArtworkSlot, hash: v.string() },
  returns: v.object({ released: v.array(v.string()) }),
  handler: async (ctx, { artistId, slot, hash }) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const artist = await store.get("artists", artistId);

    return artist === null
      ? fail("not_found", "No such artist")
      : pinArtistArtwork(store, artist, slot, hash);
  },
});
