import { v } from "convex/values";

import type { Level } from "../../commands/access";
import { register } from "../../commands/photos/albums";
import type { Handlers } from "../../commands/photos/albums";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { contributors } from "../core/lib/contributors";
import type { Contributor } from "../core/lib/contributors";
import { fail } from "../core/lib/errors";
import { pageTo, positionOf } from "../core/lib/merged";
import { printableWithin } from "../core/lib/names";
import { pageRows, paginate } from "../core/lib/paginate";
import {
  deleteGrantsOn,
  grant,
  grantOn,
  grantsOn,
  reachOf,
  requireContent,
  revoke,
  unshareAll,
  visiblePage,
} from "../core/permissions/grants";
import type { Visible } from "../core/permissions/grants";
import { placesOf, requirePhotos, selection } from "./access";
import { LOOKS_MAX, lendingFor, newestShown, photosShown } from "./lending";
import type { Lending } from "./lending";
import { isVaultPhoto, keepable } from "./life";
import { tileFor } from "./present";
import {
  ALBUM_MAX,
  addEntries,
  deleteAlbum,
  detailsOf,
  dropEntries,
  entryOf,
  makeAlbum,
  touchAlbum,
} from "./write";

type AlbumId = Id<"photoAlbums">;

type Album = Awaited<ReturnType<Handlers["get"]>>;

/** The most photos one page of an album holds. */
const PAGE_MAX = 200;

/** The most albums one page lists; each looks at its share of `LOOKS_MAX` photos for a cover. */
const ALBUMS_MAX = 50;

/** Entries one page of a purge deletes. */
const PURGE_PAGE = 500;

/** The longest name of an album, in characters. */
const NAME_MAX = 120;

/**
 * Grants a summary reads to tell whether an album is shared by name: the first three, of which one
 * is someone else's whenever anyone else holds one, since only the owner and the household are not.
 */
const SHARING_PEEK = 3;

/**
 * The documents listing an album reads besides the photos it looks at: its row and details, its
 * owner, the household's grant and the first three, and the cover's place, lender, and favorite.
 */
const ALBUM_READS = 11;

const refOf = (id: AlbumId) => ({ type: "photoAlbum", id }) as const;

const ACCESS: Readonly<Record<Level, Album["access"]>> = {
  view: "viewer",
  edit: "collaborator",
  manage: "owner",
};

const albumName = (typed: string): string =>
  printableWithin(typed, NAME_MAX) ??
  fail("invalid_args", `Name the album with 1 to ${NAME_MAX} printable characters`);

/** An album's photos by the date they were taken. */
const BY_DATE = {
  keyFrom: (text: string): number | null => {
    const takenAt = text === "" ? Number.NaN : Number(text);

    return Number.isSafeInteger(takenAt) ? takenAt : null;
  },
};

/** What the summaries of one call share. */
interface Summaries {
  readonly db: DatabaseReader;
  readonly caller: Caller;
  readonly lending: Lending;
  readonly named: (userId: Id<"users">) => Promise<Contributor | null>;
}

const summariesFor = async (db: DatabaseReader, caller: Caller): Promise<Summaries> => {
  const reach = await reachOf(db, caller);

  return {
    db,
    caller,
    lending: lendingFor(db, reach, placesOf(db, reach)),
    named: contributors(db),
  };
};

/**
 * The details of an album whose row was read in this call.
 *
 * @throws Error when it has none, which only a defect gives.
 */
const requireDetails = async (
  db: DatabaseReader,
  albumId: AlbumId,
): Promise<Doc<"photoAlbumDetails">> => {
  const details = await detailsOf(db, albumId);

  if (details === null) throw new Error(`Album ${albumId} has no details`);

  return details;
};

/** An album as the caller sees it at `level`, whose cover is among its newest `looks` photos. */
const summarize = async (
  { db, caller, lending, named }: Summaries,
  { doc, level }: Visible<"photoAlbum">,
  looks: number,
): Promise<Album> => {
  const details = await requireDetails(db, doc._id);

  const [household, firstGrants, owner, cover] = await Promise.all([
    grantOn(db, refOf(doc._id), "household"),
    grantsOn(db, refOf(doc._id), SHARING_PEEK),
    named(doc.ownerId),
    newestShown(db, lending, details, looks),
  ]);

  return {
    id: doc._id,
    name: details.name,
    owner,
    access: ACCESS[level],
    visibility: household === null ? "private" : "shared",
    sharedWithPeople: firstGrants.some(
      (row) => row.principal !== "household" && row.principal !== doc.ownerId,
    ),
    count: level === "view" ? null : details.count,
    cover: cover === null ? null : await tileFor(db, caller, cover),
    updatedAt: details.updatedAt,
  };
};

export const {
  list,
  get,
  items,
  create,
  rename,
  remove,
  addPhotos,
  removePhotos,
  lends,
  share,
  unshare,
} = register({
  list: async (ctx, { paginationOpts }, caller) => {
    const page = await visiblePage(
      ctx,
      caller,
      "photoAlbum",
      paginationOpts,
      ALBUM_READS,
      ALBUMS_MAX,
    );

    const summaries = await summariesFor(ctx.db, caller);
    const looks = Math.floor(LOOKS_MAX / Math.max(page.page.length, 1));

    return {
      ...page,
      page: await Promise.all(page.page.map(async (album) => summarize(summaries, album, looks))),
    };
  },
  get: async (ctx, { albumId }, caller) =>
    summarize(
      await summariesFor(ctx.db, caller),
      await requireContent(ctx, caller, "view", refOf(albumId)),
      LOOKS_MAX,
    ),
  /** It reads nothing that changes with the album's name, count, or time, so no page reruns then. */
  items: async (ctx, { albumId, paginationOpts }, caller) => {
    const after = positionOf(BY_DATE, paginationOpts.cursor);
    const through = positionOf(BY_DATE, paginationOpts.endCursor);

    await requireContent(ctx, caller, "view", refOf(albumId));

    const reach = await reachOf(ctx.db, caller);
    const lending = lendingFor(ctx.db, reach, placesOf(ctx.db, reach));

    const rows =
      through === null ? Math.min(pageRows(paginationOpts.numItems), PAGE_MAX) : PAGE_MAX;

    const shown = await photosShown(ctx.db, lending, albumId, { after, through, rows });

    const tiles = await Promise.all(
      shown.photos.map(async (seen) => ({
        ...(await tileFor(ctx.db, caller, seen)),
        lent: seen.sight === "album",
      })),
    );

    return pageTo(tiles, shown, through);
  },
  create: async (ctx, { name }, caller) => ({
    albumId: await makeAlbum(ctx, caller.userId, albumName(name)),
  }),
  rename: async (ctx, { albumId, name }, caller) => {
    const named = albumName(name);

    await requireContent(ctx, caller, "manage", refOf(albumId));
    await touchAlbum(ctx.db, albumId, { name: named });

    return null;
  },
  remove: async (ctx, { albumId }, caller) => {
    await requireContent(ctx, caller, "manage", refOf(albumId));
    await deleteGrantsOn(ctx, refOf(albumId));
    await deleteAlbum(ctx.db, albumId);
    await ctx.scheduler.runAfter(0, internal.photos.albums.purgeEntries, { albumId });

    return null;
  },
  /**
   * Only a photo in the caller's own vault, or in a library they view, can be added: one an album
   * lends them is in neither, so nobody passes it on.
   */
  addPhotos: async (ctx, { albumId, photoIds }, caller) => {
    await requireContent(ctx, caller, "edit", refOf(albumId));

    const found = await requirePhotos(ctx.db, caller, "view", photoIds);

    if (!found.every(({ photo }) => keepable(photo))) {
      return fail(
        "conflict",
        "Only a photo that is ready, and not missing or in the trash, can be in an album",
      );
    }

    const held = await Promise.all(
      found.map(async ({ photo }) => entryOf(ctx.db, albumId, photo._id)),
    );

    const added = found.flatMap(({ photo }, n) => (held[n] === null ? [photo] : []));

    if (added.length === 0) return [];

    if ((await requireDetails(ctx.db, albumId)).count + added.length > ALBUM_MAX) {
      return fail("conflict", `An album holds up to ${ALBUM_MAX} photos`);
    }

    await addEntries(ctx.db, albumId, caller.userId, added);

    return added.map(({ _id }) => _id);
  },
  removePhotos: async (ctx, { albumId, photoIds }, caller) => {
    await requireContent(ctx, caller, "edit", refOf(albumId));

    const entries = await Promise.all(
      selection(photoIds).map(async (id) => entryOf(ctx.db, albumId, id)),
    );

    const found = entries.flatMap((entry) => (entry === null ? [] : [entry]));

    if (found.length > 0) await dropEntries(ctx.db, found);

    return found.map(({ photoId }) => photoId);
  },
  lends: async (ctx, { albumId, userId }, caller) => {
    await requireContent(ctx, caller, "manage", refOf(albumId));

    const theirs = ctx.db
      .query("photoAlbumItems")
      .withIndex("by_adder_album", (q) => q.eq("addedBy", userId).eq("albumId", albumId));

    let looks = 0;

    for await (const { photoId } of theirs) {
      const photo = await ctx.db.get(photoId);

      if (looks === LOOKS_MAX || (photo !== null && isVaultPhoto(photo))) return { lends: true };

      looks += 1;
    }

    return { lends: false };
  },
  share: async (ctx, { albumId, principal }, caller) => {
    const ref = refOf(albumId);

    if (principal.kind === "household") {
      await grant(ctx, caller, ref, principal, "view");
    } else {
      const { userId, role } = principal;

      if (userId === caller.userId) return fail("invalid_args", "You already see this album");

      const held = await grantOn(ctx.db, ref, userId);

      const level =
        role === undefined
          ? (held?.level ?? "view")
          : role === "collaborator"
            ? ("edit" as const)
            : ("view" as const);

      await grant(ctx, caller, ref, { kind: "user", userId }, level);
    }

    await touchAlbum(ctx.db, albumId);

    return null;
  },
  unshare: async (ctx, { albumId, principal }, caller) => {
    const ref = refOf(albumId);
    const leaving = principal?.kind === "user" && principal.userId === caller.userId;

    if (principal === undefined) {
      await unshareAll(ctx, caller, ref);
    } else {
      // Leaving needs a share by name: an album shared with everyone stays open to whoever sees it
      // until its owner stops that.
      if (leaving) {
        const { doc: album } = await requireContent(ctx, caller, "view", ref);

        if (album.ownerId === caller.userId) {
          return fail("conflict", "You own this album; delete it or stop sharing it");
        }

        if ((await grantOn(ctx.db, ref, caller.userId)) === null) {
          return fail("not_found", "This album isn't shared with you by name");
        }
      }

      await revoke(ctx, caller, ref, principal);
    }

    if (!leaving) await touchAlbum(ctx.db, albumId);

    return null;
  },
});

/**
 * Deletes one page of a deleted album's entries, and schedules the next. Nothing reads them once
 * their album is gone.
 */
export const purgeEntries = internalMutation({
  args: { albumId: v.id("photoAlbums") },
  returns: v.null(),
  handler: async (ctx, { albumId }) => {
    const entries = await ctx.db
      .query("photoAlbumItems")
      .withIndex("by_album_taken", (q) => q.eq("albumId", albumId))
      .take(PURGE_PAGE);

    await dropEntries(ctx.db, entries);

    if (entries.length === PURGE_PAGE) {
      await ctx.scheduler.runAfter(0, internal.photos.albums.purgeEntries, { albumId });
    }

    return null;
  },
});

/**
 * Deletes one page of the photos of their vault that someone added to an album before they could no
 * longer edit it, and schedules the next, so that sharing it with them again does not lend those
 * again. `until` is when they made the last of those entries, each of which has a time of its own, so
 * what they add once they are let back in stays. The photos of libraries they added stay too, since
 * they were never theirs to lend.
 */
export const withdraw = internalMutation({
  args: {
    albumId: v.id("photoAlbums"),
    userId: v.id("users"),
    until: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, { albumId, userId, until, cursor }) => {
    const page = await paginate(
      ctx.db,
      {
        table: "photoAlbumItems",
        index: "by_adder_album",
        range: (q) => q.eq("addedBy", userId).eq("albumId", albumId).lte("_creationTime", until),
      },
      { numItems: PURGE_PAGE, cursor },
    );

    const theirs = await Promise.all(
      page.page.map(async (entry) => {
        const photo = await ctx.db.get(entry.photoId);

        return photo === null || isVaultPhoto(photo) ? [entry] : [];
      }),
    );

    await dropEntries(ctx.db, theirs.flat());

    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.photos.albums.withdraw, {
        albumId,
        userId,
        until,
        cursor: page.continueCursor,
      });
    }

    return null;
  },
});
