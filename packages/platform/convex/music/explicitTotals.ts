import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader } from "../_generated/server";
import type { ItemGate } from "../core/permissions/grants";
import { readsOf } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import { NO_COST, meterFrom } from "./budget";
import { paid, rowsOf } from "./reads";
import { explicitTotalsOf, nothingMoved } from "./totals";
import type { Totals, TrackTotals } from "./totals";
import { musicStore } from "./write";

/** The catalog rows one catch-up step can safely read and update. */
const BACKFILL_PAGE = 64;

/** Gives the next page most of a second's write budget to itself. */
const BACKFILL_DELAY_MS = 1000;

/** Explicit tracks a reader counts directly while the catch-up still has work. */
const PENDING_MAX = 64;

/** The two explicit counters, each of at most 16 shards. */
const EXPLICIT_READS = readsOf(2, 32);

const ZERO: TrackTotals = { tracks: 0, durationMs: 0 };

const add = (left: TrackTotals, right: TrackTotals): TrackTotals => ({
  tracks: left.tracks + right.tracks,
  durationMs: left.durationMs + right.durationMs,
});

const count = (tracks: ReadonlyArray<Doc<"tracks">>): TrackTotals => ({
  tracks: tracks.length,
  durationMs: tracks.reduce((sum, track) => sum + track.durationMs, 0),
});

const without = (all: TrackTotals, explicit: TrackTotals): TrackTotals => ({
  tracks: all.tracks - explicit.tracks,
  durationMs: all.durationMs - explicit.durationMs,
});

/** Totals for the songs this gate can show. During catch-up a library too large to count is omitted. */
export const visibleLibraryTotals = async (
  db: DatabaseReader,
  budget: ReadBudget,
  gate: ItemGate,
  all: Totals,
): Promise<Totals> => {
  if (gate.admits({ domain: "music", explicit: true })) return all;

  const pending = async (limit: number) =>
    db
      .query("tracks")
      .withIndex("by_uncounted_explicit", (q) =>
        q
          .eq("explicit", true)
          .eq("missing", false)
          .eq("explicitCounted", undefined)
          .eq("libraryId", gate.library._id),
      )
      .take(limit);

  if (!budget.take(EXPLICIT_READS)) return { ...all, ...ZERO };

  const [explicit, first] = await Promise.all([
    explicitTotalsOf(db, gate.library._id),
    paid(budget, rowsOf("tracks", 1), async () => pending(1)),
  ]);

  if (first === null) return { ...all, ...ZERO };

  if (first.length === 0) return { ...all, ...without(all, explicit) };

  const rest = await paid(budget, rowsOf("tracks", PENDING_MAX + 1), async () =>
    pending(PENDING_MAX + 1),
  );

  return {
    ...all,
    ...(rest === null || rest.length > PENDING_MAX
      ? ZERO
      : without(all, add(explicit, count(rest)))),
  };
};

/** The count and duration of the songs this gate can show in an album. */
export const visibleAlbumTotals = async (
  db: DatabaseReader,
  gate: ItemGate,
  album: Doc<"albums">,
): Promise<TrackTotals> => {
  const all = { tracks: album.trackCount, durationMs: album.durationMs };

  if (gate.admits({ domain: "music", explicit: true })) return all;

  const pending = await db
    .query("tracks")
    .withIndex("by_album_explicit", (q) =>
      q
        .eq("albumId", album._id)
        .eq("explicit", true)
        .eq("missing", false)
        .eq("explicitCounted", undefined),
    )
    .take(PENDING_MAX + 1);

  return pending.length > PENDING_MAX
    ? ZERO
    : without(all, add(album.explicitTotals ?? ZERO, count(pending)));
};

/** Counts a page of older explicit tracks, marking each in the transaction that adds its totals. */
export const catchUp = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));

    const tracks = await store.take(
      "tracks",
      (query) =>
        query.withIndex("by_uncounted_explicit", (q) =>
          q.eq("explicit", true).eq("missing", false).eq("explicitCounted", undefined),
        ),
      BACKFILL_PAGE,
    );

    const albums = new Map<Id<"albums">, TrackTotals>();
    const libraries = new Map<Id<"libraries">, TrackTotals>();

    await Promise.all(
      tracks.map(async (track) => {
        const one = { tracks: 1, durationMs: track.durationMs };

        albums.set(track.albumId, add(albums.get(track.albumId) ?? ZERO, one));
        libraries.set(track.libraryId, add(libraries.get(track.libraryId) ?? ZERO, one));
        await store.setTrackExplicitCounted(track._id);
      }),
    );

    await Promise.all(
      [...albums].map(async ([id, moved]) => {
        const album = await store.get("albums", id);

        if (album === null) return;

        await store.setAlbumCounts(id, {
          trackCount: album.trackCount,
          durationMs: album.durationMs,
          explicitTotals: add(album.explicitTotals ?? ZERO, moved),
        });
      }),
    );
    await Promise.all(
      [...libraries].map(async ([id, explicit]) =>
        store.moveTotals(id, { ...nothingMoved, explicit }),
      ),
    );

    if (tracks.length === BACKFILL_PAGE) {
      await ctx.scheduler.runAfter(BACKFILL_DELAY_MS, internal.music.explicitTotals.catchUp, {});
    }

    return null;
  },
});
