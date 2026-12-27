import { v } from "convex/values";

import type { Id } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { serverQuery } from "../core/lib/serverFacing";

/**
 * Hashes one `inUse` call checks at most: each checks four index ranges, one per table that
 * holds hashes, well inside Convex's read and range limits. An artist's `portraitHash` and
 * `coverHash` are always the hash of one of its `artistArtwork` layers.
 */
const IN_USE_MAX = 200;

/** Distinct hashes one `hashes` page lists: one index range and one document at its bound each. */
const HASHES_PAGE = 200;

const ART_TABLES = ["tracks", "albums", "artists", "artistArtwork"] as const;

/** Whether a track, album, artist, or artist artwork layer of `libraryId`, or of any library, uses `hash`. */
export const isHashInUse = async (
  db: DatabaseReader,
  hash: string,
  libraryId?: Id<"libraries">,
): Promise<boolean> => {
  const rows = await Promise.all(
    ART_TABLES.map(async (table) =>
      db
        .query(table)
        .withIndex("by_art", (q) => {
          const uses = q.eq("artHash", hash);

          return libraryId === undefined ? uses : uses.eq("libraryId", libraryId);
        })
        .first(),
    ),
  );

  return rows.some((row) => row !== null);
};

/**
 * Which of up to 200 artwork hashes any track, album, artist, or `artistArtwork` layer of any
 * library still uses, so the server deletes released artwork without listing every hash in use.
 * Refuses more than 200 with `invalid_args`.
 */
export const inUse = serverQuery({
  args: { hashes: v.array(v.string()) },
  returns: v.object({ inUse: v.array(v.string()) }),
  handler: async (ctx, { hashes }) => {
    if (hashes.length > IN_USE_MAX) {
      return fail("invalid_args", `Check at most ${IN_USE_MAX} hashes at once`);
    }

    const used = await Promise.all(hashes.map((hash) => isHashInUse(ctx.db, hash)));

    return { inUse: hashes.filter((_, index) => used[index] === true) };
  },
});

/**
 * One page of the distinct artwork hashes the rows of `table` in every library use,
 * after `cursor`, the last hash of the page before, so the server deletes stored artwork nothing
 * uses any more. Walk each table from a null cursor until `done`. Each hash is read once however
 * many rows use it, so the cursor is exact.
 */
export const hashes = serverQuery({
  args: {
    table: v.union(...ART_TABLES.map((table) => v.literal(table))),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.object({ hashes: v.array(v.string()), cursor: v.string(), done: v.boolean() }),
  handler: async (ctx, { table, cursor }) => {
    const after = async (
      from: string,
      found: ReadonlyArray<string>,
    ): Promise<ReadonlyArray<string>> => {
      if (found.length === HASHES_PAGE) return found;

      const next = await ctx.db
        .query(table)
        .withIndex("by_art", (q) => q.gt("artHash", from))
        .first();

      const hash = next?.artHash ?? null;

      return hash === null ? found : after(hash, [...found, hash]);
    };

    const found = await after(cursor ?? "", []);
    const last = found.at(-1);

    return {
      hashes: [...found],
      cursor: last ?? cursor ?? "",
      done: found.length < HASHES_PAGE,
    };
  },
});
