import type { IndexRangeBuilder, NamedIndex, NamedTableInfo } from "convex/server";
import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { DataModel, Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import { inOrder } from "../core/lib/inOrder";
import type { Reach } from "../core/permissions/grants";
import { filtersExplicit } from "./access";
import { NO_COST, meterFrom, repeated, sumCost } from "./budget";
import { genreKeyOf, genreNameOf } from "./fit";
import type { GenreAudience } from "./validators";
import { atBound, musicStore } from "./write";
import type { GenreShelf, MusicStore, Stored } from "./write";

/**
 * Who sees which album in its genre, and how many a genre holds. An album is on one shelf at most:
 * its library, its genre's key, and its audience. `genres` counts the albums of each shelf, and an
 * album keeps the shelf it was counted on, so filing it again moves only the difference and never
 * counts it twice, whatever filed it before.
 */

/** Albums one page of the catch-up files: each patches itself and may move a genre. */
const FILING_PAGE = 100;

/** Gives scans most of a second's write budget between pages. */
const FILING_DELAY_MS = 1000;

/** On no shelf: an album with no genre, or with no song on disk. */
export const OFF_SHELF: GenreShelf = { genreKey: null, genreAudience: null };

/** Filing one album at most: the genre it leaves and the one it joins, each read and moved. */
export const GENRE_FILING = repeated(sumCost([atBound.read("genres"), atBound.patch("genres")]), 2);

/** An album's fields that decide its shelf, and the shelf it is on. */
type Filed = Pick<
  Stored<"albums">,
  "libraryId" | "genre" | "genreKey" | "genreAudience" | "trackCount" | "explicitTotals"
>;

/** The shelf `album` belongs on, its explicit songs all counted. */
const shelfOf = ({ genre, trackCount, explicitTotals }: Filed): GenreShelf => {
  const genreKey = genreKeyOf(genre ?? "");

  if (genreKey === "" || trackCount === 0) return OFF_SHELF;

  return {
    genreKey,
    genreAudience: trackCount > (explicitTotals?.tracks ?? 0) ? "everyone" : "unfiltered",
  };
};

interface Move {
  readonly libraryId: Id<"libraries">;
  readonly audience: GenreAudience;
  readonly key: string;
  /** The genre as an album joining it spells it, null when none joined. */
  readonly name: string | null;
  readonly step: number;
}

/** One library's genres and their albums as one audience sees them. */
export interface Shelf {
  readonly libraryId: Id<"libraries">;
  readonly audience: GenreAudience;
}

/** The audiences the caller of `reach` belongs to. */
export const audiencesOf = (reach: Reach): ReadonlyArray<GenreAudience> =>
  filtersExplicit(reach) ? ["everyone"] : ["everyone", "unfiltered"];

/** `by_genre` narrowed to the albums of the genre `key` on `shelf`, whose `year` comes next. */
export const onShelf = (
  q: IndexRangeBuilder<Doc<"albums">, NamedIndex<NamedTableInfo<DataModel, "albums">, "by_genre">>,
  { libraryId, audience }: Shelf,
  key: string,
) => q.eq("genreKey", key).eq("libraryId", libraryId).eq("genreAudience", audience);

/** The genre writes of one mutation. */
export interface GenreShelves {
  /**
   * Notes where `album` belongs, given with the counts its caller writes. Answers the shelf to
   * write to its row, or null when it is on that shelf already.
   */
  readonly file: (album: Filed) => GenreShelf | null;
  /** Moves each genre's count once by what `file` noted. Call it at the mutation's end. */
  readonly settle: () => Promise<void>;
}

export const genreShelves = (store: MusicStore): GenreShelves => {
  const moves = new Map<string, Move>();

  const note = (
    { libraryId, genre }: Filed,
    { genreKey: key, genreAudience: audience }: GenreShelf,
    step: 1 | -1,
  ): void => {
    if (key === null || audience === null) return;

    const id = `${libraryId}\u0000${audience}\u0000${key}`;
    const known = moves.get(id);

    moves.set(id, {
      libraryId,
      audience,
      key,
      name: known?.name ?? (step === 1 && genre !== null ? genreNameOf(genre) : null),
      step: (known?.step ?? 0) + step,
    });
  };

  return {
    file: (album) => {
      const next = shelfOf(album);
      const { genreKey = null, genreAudience = null } = album;

      if (album.genreKey === next.genreKey && album.genreAudience === next.genreAudience) {
        return null;
      }

      note(album, { genreKey, genreAudience }, -1);
      note(album, next, 1);

      return next;
    },
    settle: async () => {
      await inOrder([...moves.values()], async ({ libraryId, audience, key, name, step }) => {
        if (step === 0) return;

        const row = await store.unique("genres", (q) =>
          q.withIndex("by_library_key", (index) =>
            index.eq("libraryId", libraryId).eq("audience", audience).eq("key", key),
          ),
        );

        const albumCount = (row?.albumCount ?? 0) + step;

        if (row === null) {
          if (name !== null) {
            await store.insertGenre({ libraryId, audience, key, name, albumCount });
          }
        } else if (albumCount > 0) {
          await store.setGenreCount(row._id, albumCount);
        } else {
          await store.deleteGenre(row._id);
        }
      });
    },
  };
};

/**
 * Files a page of the albums an older release stored, and schedules the next. It files nothing until
 * `explicitTotals.catchUp` has counted every older explicit song, since an album with an uncounted
 * one could show a filtered person a genre whose every song is explicit.
 */
export const catchUp = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));

    const uncounted = await store.first("tracks", (q) =>
      q.withIndex("by_uncounted_explicit", (index) =>
        index.eq("explicit", true).eq("missing", false).eq("explicitCounted", undefined),
      ),
    );

    if (uncounted !== null) return null;

    const albums: ReadonlyArray<Doc<"albums">> = await store.take(
      "albums",
      (q) => q.withIndex("by_genre", (index) => index.eq("genreKey", undefined)),
      FILING_PAGE,
    );

    const shelves = genreShelves(store);

    await inOrder(albums, async (album) => {
      const shelf = shelves.file(album);

      if (shelf !== null) await store.setAlbumShelf(album._id, shelf);
    });

    await shelves.settle();

    if (albums.length === FILING_PAGE) {
      await ctx.scheduler.runAfter(FILING_DELAY_MS, internal.music.genreShelves.catchUp, {});
    }

    return null;
  },
});
