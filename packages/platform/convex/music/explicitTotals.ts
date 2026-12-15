import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader } from "../_generated/server";
import type { ItemGate, Reach } from "../core/permissions/grants";
import { ratingHides } from "../core/permissions/policy";
import { readBudget, readsOf } from "../movies/reads";
import type { ReadBudget } from "../movies/reads";
import { NO_COST, meterFrom } from "./budget";
import { TABLE_BYTES } from "./fit";
import { LIST_PAGE_MAX, paid, rowsOf } from "./reads";
import { explicitTotalsOf, nothingMoved } from "./totals";
import type { Totals, TrackTotals } from "./totals";
import { musicStore } from "./write";

/** A song can update ten artists, one album and two counters. At row bounds 24 fit in 4 MiB. */
const BACKFILL_PAGE = 24;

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

type Pending = ReadonlyArray<Doc<"tracks">> | null;

/**
 * Each card can use a library and an album range. Together they spend at most half the
 * 2,000 documents and 4 MiB CALL_READS leaves for fixed work. Reserve each range
 * after settling the last, so even full pages can check every library when no work is pending.
 * A null result withholds the count until the remaining work fits.
 */
const pendingTracks = () => {
  const budget = readBudget(readsOf(2 * LIST_PAGE_MAX, 1000, 2 * 1024 * 1024));

  let previous: Promise<Pending> = Promise.resolve([]);

  return (read: (limit: number) => Promise<Array<Doc<"tracks">>>): Promise<Pending> => {
    previous = previous.then(async () => {
      const { documents, bytes } = budget.left();
      const limit = Math.min(PENDING_MAX + 1, documents, Math.floor(bytes / TABLE_BYTES.tracks));

      if (limit < 1) return null;

      const rows = await paid(budget, rowsOf("tracks", limit), async () => read(limit));

      return rows?.length === limit ? null : rows;
    });

    return previous;
  };
};

interface VisibleCounts {
  readonly album: (album: Doc<"albums">, view: "card" | "detail") => Promise<TrackTotals>;
  readonly artist: (artist: Doc<"artists">) => Promise<number | undefined>;
}

/** Visible song totals for cards and details that have already passed the library access check. */
export const visibleCounts = (db: DatabaseReader, reach: Reach): VisibleCounts => {
  const { principal } = reach.lent?.maker ?? reach;

  const filtered =
    principal.kind === "person" &&
    principal.restrictions !== null &&
    ratingHides(principal.restrictions, { domain: "music", explicit: true });

  const pending = pendingTracks();
  const known = new Map<Id<"libraries">, Promise<Pending>>();

  const inLibrary = (id: Id<"libraries">): Promise<Pending> => {
    const cached = known.get(id);

    if (cached !== undefined) return cached;

    const rows = pending(async (limit) =>
      db
        .query("tracks")
        .withIndex("by_uncounted_credits", (q) =>
          q
            .eq("explicit", true)
            .eq("missing", false)
            .eq("explicitCreditsCounted", undefined)
            .eq("libraryId", id),
        )
        .take(limit),
    );

    known.set(id, rows);

    return rows;
  };

  const inAlbum = (id: Id<"albums">) =>
    pending(async (limit) =>
      db
        .query("tracks")
        .withIndex("by_album_explicit", (q) =>
          q
            .eq("albumId", id)
            .eq("explicit", true)
            .eq("missing", false)
            .eq("explicitCounted", undefined),
        )
        .take(limit),
    );

  return {
    album: async (album, view) => {
      const all = { tracks: album.trackCount, durationMs: album.durationMs };

      if (!filtered) return all;

      // A detail page only needs this album. A page of cards shares the library lookup
      // and narrows it to the album if the whole library has too much work pending.
      const library = view === "card" ? await inLibrary(album.libraryId) : null;

      const waiting =
        library === null
          ? await inAlbum(album._id)
          : library.filter((track) => !track.explicitCounted && track.albumId === album._id);

      return waiting === null
        ? ZERO
        : without(all, add(album.explicitTotals ?? ZERO, count(waiting)));
    },
    artist: async (artist) => {
      const all = artist.trackCount ?? 0;

      if (!filtered || all === 0) return all;

      const library = await inLibrary(artist.libraryId);

      if (library === null) return undefined;

      const waiting = library.filter(
        (track) => track.credits?.some((credit) => credit.artistId === artist._id) === true,
      );

      return all - (artist.explicitTrackCount ?? 0) - waiting.length;
    },
  };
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
        query.withIndex("by_uncounted_credits", (q) =>
          q.eq("explicit", true).eq("missing", false).eq("explicitCreditsCounted", undefined),
        ),
      BACKFILL_PAGE,
    );

    const artists = new Map<Id<"artists">, number>();
    const albums = new Map<Id<"albums">, TrackTotals>();
    const libraries = new Map<Id<"libraries">, TrackTotals>();

    await Promise.all(
      tracks.map(async (track) => {
        for (const { artistId } of track.credits ?? []) {
          artists.set(artistId, (artists.get(artistId) ?? 0) + 1);
        }

        if (!track.explicitCounted) {
          const one = { tracks: 1, durationMs: track.durationMs };
          albums.set(track.albumId, add(albums.get(track.albumId) ?? ZERO, one));
          libraries.set(track.libraryId, add(libraries.get(track.libraryId) ?? ZERO, one));
        }

        await store.setTrackExplicitCounted(track._id);
      }),
    );

    await Promise.all(
      [...artists].map(async ([id, moved]) => {
        const artist = await store.get("artists", id);

        if (artist === null) return;

        await store.setArtistCounts(id, {
          albumCount: artist.albumCount,
          trackCount: artist.trackCount ?? 0,
          explicitTrackCount: (artist.explicitTrackCount ?? 0) + moved,
        });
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
