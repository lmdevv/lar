import { v } from "convex/values";

import { leaseAnswer } from "../core/jobs/held";
import { lease } from "../core/jobs/model";
import type { Lease } from "../core/jobs/model";
import type { JobCtx } from "../core/jobs/store";
import { inOrder } from "../core/lib/inOrder";
import { paginate } from "../core/lib/paginate";
import { serverMutation } from "../core/lib/serverFacing";
import { withScanLease } from "../core/scans";
import type { HeldScan } from "../core/scans";
import { pathFits } from "../movies/bounds";
import {
  ARTIST_ARTWORK_LAYERS_MAX,
  DROP_LAYER_MOST,
  dropArtistLayer,
  recomputeArtistArtwork,
} from "./artistArtwork";
import { CALL_COST, cost, meterFrom, repeated, sumCost, whileBudget } from "./budget";
import { catalogBatch } from "./catalog";
import type { CatalogBatch } from "./catalog";
import { rechecksFor } from "./credits";
import { forgetFor } from "./listening";
import { DOCUMENT_BYTES, keyOf } from "./fit";
import {
  artistSidecarSync,
  knownArtistSidecar,
  knownTrack,
  scannedLyrics,
  scannedTrack,
} from "./validators";
import type { ArtistArtworkSlot } from "./validators";
import { atBound, musicStore } from "./write";

/**
 * The most files, moves, or paths one call takes as arguments. How many of them it writes is the
 * call's budget's to decide (`budget.ts`): it writes the leading ones whose worst case fits and
 * answers how many (`done`), and the server sends the rest again (ADR 0024).
 */
const BATCH_MAX = 500;

/**
 * A scanner call's own work, charged before its first item: the lease check, the library, its
 * folders and claims, its item count, and its totals at the end (`MusicStore.moveTotals`).
 */
const FIXED_COST = cost(30, 12, 64 * 1024, 4 * 1024);

/**
 * Tracks one `known` call reads: as many as 12 MiB holds at their bound, alone or each with its
 * album, so a page of tracks with long names never reads past Convex's 16 MiB.
 */
const KNOWN_PAGE = Math.floor((12 * 1024 * 1024) / DOCUMENT_BYTES.tracks);

const KNOWN_CREDITS_PAGE = Math.floor(
  (12 * 1024 * 1024) / (DOCUMENT_BYTES.tracks + DOCUMENT_BYTES.albums),
);

const checkBatch = (count: number): void => {
  if (count > BATCH_MAX) throw new Error(`A batch holds at most ${BATCH_MAX} files; got ${count}`);
};

/** Answers what a scanner write's batch settled: the tracks it put on and took off the disk. */
const scanWrite = <Value>(
  ctx: JobCtx,
  held: Lease,
  write: (
    batch: CatalogBatch,
    scan: HeldScan,
  ) => Promise<(released: ReadonlyArray<string>) => Value>,
) =>
  withScanLease(ctx, "music", held, async (scan) => {
    const batch = catalogBatch(
      musicStore(ctx.db, meterFrom(FIXED_COST)),
      scan.library._id,
      rechecksFor(ctx, scan.library._id),
      forgetFor(ctx),
    );

    const answer = await write(batch, scan);
    const settled = await batch.finish();

    return { ...settled, value: answer(settled.value) };
  });

/**
 * A page of the tracks the library lists inside its folders now, missing ones included, from
 * `cursor`, with what a scan compares to skip unchanged files and find moved and missing ones.
 * Fingerprints come back as stored: a file without folder artwork has null, and one over 1,024
 * characters is kept as `uniqueWithin` makes it (`fit.ts`), so the server compares its own
 * through the same bound.
 * With `credits` each track also brings its album's artists, which costs a read of the album.
 * `from` and `to` bound the page to paths from `from` up to `to`, so the server can read ranges of
 * a large library side by side. Rows of a removed folder are the purge's to delete.
 */
export const known = serverMutation({
  args: {
    lease,
    cursor: v.union(v.string(), v.null()),
    credits: v.boolean(),
    from: v.optional(v.string()),
    to: v.optional(v.string()),
  },
  returns: leaseAnswer(
    v.object({ files: v.array(knownTrack), continueCursor: v.string(), isDone: v.boolean() }),
  ),
  handler: (ctx, { lease: held, cursor, credits, from, to }) =>
    withScanLease(ctx, "music", held, async (scan) => {
      const found = await paginate(
        ctx.db,
        {
          table: "tracks",
          index: "by_library_path",
          range: (q) => {
            const library = q.eq("libraryId", scan.library._id);
            const lower = from === undefined ? library : library.gte("path", from);

            return to === undefined ? lower : lower.lt("path", to);
          },
        },
        { numItems: credits ? KNOWN_CREDITS_PAGE : KNOWN_PAGE, cursor },
      );

      const kept = found.page.filter((track) => scan.keeps(track.path));
      const albumIds = credits ? [...new Set(kept.map((track) => track.albumId))] : [];

      const albums = new Map(
        await Promise.all(
          albumIds.map(async (albumId) => [albumId, await ctx.db.get(albumId)] as const),
        ),
      );

      return {
        value: {
          files: kept.map((track) => {
            const album = albums.get(track.albumId) ?? null;

            return {
              path: track.path,
              size: track.size,
              mtimeMs: track.mtimeMs,
              missing: track.missing,
              folderArt: track.folderArt,
              lyricsFiles: track.lyricsFiles,
              lyricsReader: track.lyricsReader,
              lyricsBytes: track.lyricsBytes,
              tagsReader: track.tagsReader ?? 0,
              durationMs: track.durationMs,
              title: track.title,
              artist: track.artistName,
              album: track.albumTitle,
              albumArtist: album?.artistName ?? track.artistName,
              albumArtists:
                album?.creditsTagged === true
                  ? (album.credits ?? []).map((credit) => credit.name)
                  : [],
            };
          }),
          continueCursor: found.continueCursor,
          isDone: found.isDone,
        },
        added: 0,
        removed: 0,
      };
    }),
});

/**
 * Writes the leading files of up to 500 a scan found, in order, each with its album, artist, and
 * own lyrics, as many as the call's budget admits, and answers how many it got through (`done`).
 * A path sent twice in one batch is written twice, the last one winning. `released` lists the
 * artwork the batch stopped using somewhere, for the server to check with `music/art:inUse`.
 */
export const upsert = serverMutation({
  args: { lease, tracks: v.array(scannedTrack) },
  returns: leaseAnswer(v.object({ done: v.number(), released: v.array(v.string()) })),
  handler: (ctx, { lease: held, tracks }) =>
    scanWrite(ctx, held, async (batch, scan) => {
      checkBatch(tracks.length);
      scan.admit(tracks.map((track) => track.path));

      // A path over the filesystem's limit names no real file: it counts as done, writing nothing.
      const landed = await batch.each(tracks, async (track) =>
        pathFits(track.path) ? batch.upsert(track) : null,
      );

      return (released) => ({ done: landed.length, released: [...released] });
    }),
});

/**
 * Moves the tracks of up to 500 files a scan found at new paths, renamed or moved within the
 * library, keeping each track's id and so what points at it, as many as the call's budget admits.
 * A move whose old path has no track, or whose new path has one already, writes the file as
 * `upsert` does and marks the old path missing. Answers how many it got through and how many
 * moved.
 */
export const move = serverMutation({
  args: { lease, moves: v.array(v.object({ from: v.string(), track: scannedTrack })) },
  returns: leaseAnswer(
    v.object({ done: v.number(), moved: v.number(), released: v.array(v.string()) }),
  ),
  handler: (ctx, { lease: held, moves }) =>
    scanWrite(ctx, held, async (batch, scan) => {
      checkBatch(moves.length);
      scan.admit(moves.flatMap(({ from, track }) => [from, track.path]));

      const landed = await batch.each(moves, async ({ from, track }) =>
        pathFits(from) && pathFits(track.path) ? batch.move(from, track) : false,
      );

      return (released) => ({
        done: landed.length,
        moved: landed.filter(Boolean).length,
        released: [...released],
      });
    }),
});

/**
 * Marks the leading paths of up to 500 missing, as many as the call's budget admits, keeping their
 * rows, so likes and playlists keep pointing at them. Answers how many it got through and how
 * many were newly marked. Repeating a path is harmless.
 */
export const missing = serverMutation({
  args: { lease, paths: v.array(v.string()) },
  returns: leaseAnswer(
    v.object({ done: v.number(), marked: v.number(), released: v.array(v.string()) }),
  ),
  handler: (ctx, { lease: held, paths }) =>
    scanWrite(ctx, held, async (batch, scan) => {
      checkBatch(paths.length);

      const marked = await batch.each(scan.admit(paths), async (path) =>
        pathFits(path) ? batch.markMissing(path) : false,
      );

      return (released) => ({
        done: marked.length,
        marked: marked.filter(Boolean).length,
        released: [...released],
      });
    }),
});

/**
 * Saves the lyrics a scan read again for up to 500 files whose audio did not change, as old
 * music's `saveLocalLyrics` did: a lyric file beside one was added, edited, or removed, or a newer
 * reader reads its lyrics. Only the lyrics and their fingerprint change. A path with no track is
 * skipped. Answers how many it got through and how many it saved.
 */
export const lyrics = serverMutation({
  args: { lease, tracks: v.array(scannedLyrics) },
  returns: leaseAnswer(v.object({ done: v.number(), saved: v.number() })),
  handler: (ctx, { lease: held, tracks }) =>
    scanWrite(ctx, held, async (batch, scan) => {
      checkBatch(tracks.length);
      scan.admit(tracks.map((track) => track.path));

      const saved = await batch.each(tracks, async (track) =>
        pathFits(track.path) ? batch.saveLyrics(track) : false,
      );

      return () => ({ done: saved.length, saved: saved.filter(Boolean).length });
    }),
});

/** Sidecar rows one `knownArtistSidecars` call reads: each plus its artist stays well under 16 MiB. */
const SIDECARS_PAGE = 200;

/** Worst-case cost of dropping one artist's two sidecar layers, which costs more than saving them. */
const SIDECAR_UPDATE_MOST = sumCost([
  atBound.read("artists"),
  repeated(DROP_LAYER_MOST, 2),
  atBound.read("artists"),
  atBound.read("artistArtwork", ARTIST_ARTWORK_LAYERS_MAX),
  atBound.patch("artists"),
]);

/**
 * Lists the stored `sidecar` artist artwork keys for the scanned library under lease so the
 * scanner can skip unchanged sidecar files and clear removed ones.
 */
export const knownArtistSidecars = serverMutation({
  args: { lease, cursor: v.union(v.string(), v.null()) },
  returns: leaseAnswer(
    v.object({
      sidecars: v.array(knownArtistSidecar),
      continueCursor: v.string(),
      isDone: v.boolean(),
    }),
  ),
  handler: (ctx, { lease: held, cursor }) =>
    withScanLease(ctx, "music", held, async (scan) => {
      const found = await paginate(
        ctx.db,
        {
          table: "artistArtwork",
          index: "by_library_source",
          range: (q) => q.eq("libraryId", scan.library._id).eq("source", "sidecar"),
        },
        { numItems: SIDECARS_PAGE, cursor },
      );

      const sidecars = await Promise.all(
        found.page.map(async ({ artistId, slot, sidecarKey }) => {
          const artist = await ctx.db.get(artistId);

          return artist === null || sidecarKey === undefined
            ? []
            : [{ artistKey: artist.key, slot, sidecarKey }];
        }),
      );

      return {
        value: {
          sidecars: sidecars.flat(),
          continueCursor: found.continueCursor,
          isDone: found.isDone,
        },
        added: 0,
        removed: 0,
      };
    }),
});

/**
 * Syncs local artist folder sidecars (`portrait` and `cover`) for the scanned library under lease.
 * Adds, updates, or removes `source: "sidecar"` layers and recomputes effective fields without
 * ever overwriting manual overrides. Returns how many updates completed and any released hashes.
 */
export const artistSidecars = serverMutation({
  args: { lease, updates: v.array(artistSidecarSync) },
  returns: leaseAnswer(v.object({ done: v.number(), released: v.array(v.string()) })),
  handler: (ctx, { lease: held, updates }) =>
    withScanLease(ctx, "music", held, async (scan) => {
      checkBatch(updates.length);

      const store = musicStore(ctx.db, meterFrom(FIXED_COST));
      const released = new Set<string>();
      const now = Date.now();

      const done = await whileBudget(
        store.meter,
        CALL_COST,
        SIDECAR_UPDATE_MOST,
        updates,
        async (update) => {
          const key = keyOf(update.artistKey);

          const artist = await store.first("artists", (q) =>
            q.withIndex("by_library_key", (index) =>
              index.eq("libraryId", scan.library._id).eq("key", key),
            ),
          );

          if (artist === null) return false;

          const slots: ReadonlyArray<readonly [ArtistArtworkSlot, typeof update.portrait]> = [
            ["portrait", update.portrait],
            ["cover", update.cover],
          ];

          await inOrder(slots, async ([slot, entry]) => {
            const replaced =
              entry === null
                ? await dropArtistLayer(ctx, store, artist._id, slot, "sidecar")
                : await store.upsertArtistArtworkLayer({
                    artistId: artist._id,
                    libraryId: scan.library._id,
                    slot,
                    source: "sidecar",
                    artHash: entry.hash,
                    sidecarKey: entry.key,
                    updatedAt: now,
                  });

            for (const hash of replaced) released.add(hash);
          });

          await recomputeArtistArtwork(store, artist._id);

          return true;
        },
      );

      return {
        value: { done: done.length, released: [...released] },
        added: 0,
        removed: 0,
      };
    }),
});
