import type { PaginationOptions } from "convex/server";
import { getDocumentSize } from "convex/values";

import { register } from "../../commands/movies/playlists";
import type { Handlers } from "../../commands/movies/playlists";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { fail } from "../core/lib/errors";
import { printableWithin } from "../core/lib/names";
import { pageRows } from "../core/lib/paginate";
import {
  deleteGrantsOn,
  grant,
  grantCreator,
  grantsOn,
  reachOf,
  requireContent,
  revoke,
  visiblePage,
} from "../core/permissions/grants";
import type { Principal } from "../core/permissions/policy";
import { requireTitle, titleViewer } from "./access";
import { insertPlaylist, insertPlaylistItem, patchPlaylist, positionPlaylistItem } from "./write";

type PlaylistId = Id<"videoPlaylists">;

type Entry = Doc<"videoPlaylistItems">;

const LIMIT = 2000;

const ref = (id: PlaylistId) => ({ type: "videoPlaylist", id }) as const;

const entries = (db: DatabaseReader, id: PlaylistId) =>
  db.query("videoPlaylistItems").withIndex("by_playlist_position", (q) => q.eq("playlistId", id));

const nameOf = (value: string) =>
  printableWithin(value, 120) ??
  fail("invalid_args", "Use 1 to 120 printable characters for the playlist name");

const descriptionOf = (value: string) =>
  value.trim() === ""
    ? null
    : (printableWithin(value, 500) ??
      fail("invalid_args", "Use up to 500 printable characters for the description"));

const itemOf = async (db: DatabaseReader, playlistId: PlaylistId, id: Entry["_id"]) => {
  const item = await db.get(id);

  return item?.playlistId === playlistId ? item : fail("not_found", "No such playlist entry");
};

/** An entry never authorizes its title. Only the opaque entry id survives a lost grant. */
const reader = async (db: DatabaseReader, caller: Principal) => {
  const sees = titleViewer(db, caller, await reachOf(db, caller));

  return async (entry: Entry) => {
    const { titleId, episodeId } = entry;
    const title = await db.get(titleId);

    if (title === null || !(await sees(title))) return null;
    const name = title.overrides?.name ?? title.name;

    if (episodeId === null)
      return { titleId, episodeId, name, available: title.presentFileCount > 0 };
    const episode = await db.get(episodeId);

    if (episode?.titleId !== titleId) return null;

    return {
      titleId,
      episodeId,
      name: `${name} · S${episode.seasonNumber} E${episode.episodeNumber} · ${episode.name}`,
      available: episode.presentFileCount > 0,
    };
  };
};

// Positions are dense. A pinned range therefore never grows past its page size, even
// after simultaneous edits. Forty titles, episodes and their library grants fit in one read.
const PAGE = 40;

const offset = (raw: string | null | undefined, fallback: number) => {
  if (raw == null) return fallback;
  const n = Number(raw);

  return Number.isSafeInteger(n) && n >= 0 && n <= LIMIT
    ? n
    : fail("invalid_args", "Invalid playlist cursor");
};

const pageOf = async (
  db: DatabaseReader,
  playlist: Doc<"videoPlaylists">,
  start: number,
  opts: PaginationOptions,
) => {
  const from = offset(opts.cursor, 0);
  const to = offset(opts.endCursor, from + Math.min(PAGE, pageRows(opts.numItems)));

  if (to <= from || to - from > PAGE) return fail("invalid_args", "Invalid playlist page");

  const page = await db
    .query("videoPlaylistItems")
    .withIndex("by_playlist_position", (q) =>
      q.eq("playlistId", playlist._id).gte("position", start + from),
    )
    .take(to - from);

  return { page, continueCursor: String(to), isDone: start + to >= playlist.itemCount };
};

/** Resolve a whole season or show at add time. A failed expansion leaves no partial entries. */
const expand = async (
  db: DatabaseReader,
  caller: Principal,
  args: Parameters<Handlers["add"]>[1],
  room: number,
) => {
  const { titleId, episodeId, seasonNumber } = args;
  const { title } = await requireTitle(db, caller, "view", titleId);

  if (title.kind === "movie") {
    if (episodeId !== undefined || seasonNumber !== undefined)
      return fail("invalid_args", "A movie has no episodes");

    return [null];
  }

  if (episodeId !== undefined) {
    if (seasonNumber !== undefined) return fail("invalid_args", "Choose one episode or a season");

    if ((await db.get(episodeId))?.titleId !== titleId) return fail("not_found", "No such episode");

    return [episodeId];
  }

  const ids: Array<Id<"episodes">> = [];
  let bytes = 0;

  const episodes = db.query("episodes").withIndex("by_title_order", (q) => {
    const show = q.eq("titleId", titleId);

    return seasonNumber === undefined ? show : show.eq("seasonNumber", seasonNumber);
  });

  for await (const episode of episodes) {
    if (ids.length >= room) return fail("conflict", "Playlists hold up to 2,000 videos");
    bytes += getDocumentSize(episode);

    if (bytes > 12 * 1024 * 1024) return fail("conflict", "Add this show one season at a time");
    ids.push(episode._id);
  }

  return ids.length === 0 ? fail("not_found", "No episodes found") : ids;
};

// Rewrite only the interval between the old and new positions.
const reposition = async (ctx: Pick<MutationCtx, "db">, item: Entry, to: number | null) => {
  const from = item.position;

  if (to === from) return;
  const lower = to === null ? from : Math.min(from, to);
  const upper = to === null ? LIMIT : Math.max(from, to);

  const affected = await ctx.db
    .query("videoPlaylistItems")
    .withIndex("by_playlist_position", (q) =>
      q.eq("playlistId", item.playlistId).gte("position", lower).lte("position", upper),
    )
    .take(LIMIT);

  await Promise.all(
    affected.map(async (row) => {
      if (row._id === item._id)
        return to === null ? ctx.db.delete(row._id) : positionPlaylistItem(ctx.db, row._id, to);

      return positionPlaylistItem(
        ctx.db,
        row._id,
        row.position + (to !== null && to < from ? 1 : -1),
      );
    }),
  );
};

export const {
  list,
  items,
  following,
  create,
  update,
  remove,
  add,
  removeItem,
  moveItem,
  sharing,
  share,
  unshare,
  visibility,
} = register({
  list: async (ctx, { paginationOpts }, caller) => {
    const page = await visiblePage(ctx, caller, "videoPlaylist", paginationOpts);

    return {
      ...page,
      page: page.page.map(({ doc, level }) => ({
        playlistId: doc._id,
        name: doc.name,
        description: doc.description,
        access: ({ manage: "owner", edit: "collaborator", view: "viewer" } as const)[level],
      })),
    };
  },
  items: async (ctx, { playlistId, paginationOpts }, caller) => {
    const { doc } = await requireContent(ctx, caller, "view", ref(playlistId));
    const read = await reader(ctx.db, caller);
    const page = await pageOf(ctx.db, doc, 0, paginationOpts);

    return {
      ...page,
      page: await Promise.all(
        page.page.map(async (item) => ({ itemId: item._id, video: await read(item) })),
      ),
    };
  },
  following: async (ctx, { itemId, paginationOpts }, caller) => {
    const current = (await ctx.db.get(itemId)) ?? fail("not_found", "No such playlist entry");
    const { doc } = await requireContent(ctx, caller, "view", ref(current.playlistId));
    const read = await reader(ctx.db, caller);
    const page = await pageOf(ctx.db, doc, current.position + 1, paginationOpts);

    const rows = await Promise.all(
      page.page.map(async (item) => {
        const video = await read(item);

        return video?.available === true ? [{ itemId: item._id, video }] : [];
      }),
    );

    return { ...page, page: rows.flat() };
  },
  create: async (ctx, args, caller) => {
    const playlistId = await insertPlaylist(ctx.db, {
      name: nameOf(args.name),
      description: descriptionOf(args.description ?? ""),
      itemCount: 0,
    });

    await grantCreator(ctx, ref(playlistId), caller.userId);

    return { playlistId };
  },
  update: async (ctx, { playlistId, name, description }, caller) => {
    const { doc } = await requireContent(ctx, caller, "manage", ref(playlistId));
    await patchPlaylist(ctx.db, playlistId, {
      name: name === undefined ? doc.name : nameOf(name),
      description: description === undefined ? doc.description : descriptionOf(description),
    });

    return null;
  },
  remove: async (ctx, { playlistId }, caller) => {
    await requireContent(ctx, caller, "manage", ref(playlistId));
    const rows = await entries(ctx.db, playlistId).take(LIMIT);
    await Promise.all(rows.map((row) => ctx.db.delete(row._id)));
    await deleteGrantsOn(ctx, ref(playlistId));
    await ctx.db.delete(playlistId);

    return null;
  },
  add: async (ctx, args, caller) => {
    const { playlistId, titleId } = args;
    const { doc } = await requireContent(ctx, caller, "edit", ref(playlistId));

    if (doc.itemCount >= LIMIT) return fail("conflict", "Playlists hold up to 2,000 videos");
    const ids = await expand(ctx.db, caller, args, LIMIT - doc.itemCount);
    await Promise.all(
      ids.map(async (episodeId, i) =>
        insertPlaylistItem(ctx.db, { playlistId, titleId, episodeId, position: doc.itemCount + i }),
      ),
    );
    await patchPlaylist(ctx.db, playlistId, { itemCount: doc.itemCount + ids.length });

    return { added: ids.length };
  },
  removeItem: async (ctx, { playlistId, itemId }, caller) => {
    const { doc } = await requireContent(ctx, caller, "edit", ref(playlistId));
    await reposition(ctx, await itemOf(ctx.db, playlistId, itemId), null);
    await patchPlaylist(ctx.db, playlistId, { itemCount: doc.itemCount - 1 });

    return null;
  },
  moveItem: async (ctx, { playlistId, itemId, afterItemId }, caller) => {
    await requireContent(ctx, caller, "edit", ref(playlistId));

    if (itemId === afterItemId) return fail("invalid_args", "An entry cannot follow itself");
    const item = await itemOf(ctx.db, playlistId, itemId);
    const after = afterItemId === undefined ? null : await itemOf(ctx.db, playlistId, afterItemId);
    await reposition(
      ctx,
      item,
      after === null ? 0 : after.position + (item.position > after.position ? 1 : 0),
    );

    return null;
  },
  sharing: async (ctx, { playlistId }, caller) => {
    await requireContent(ctx, caller, "manage", ref(playlistId));
    const rows = await grantsOn(ctx.db, ref(playlistId));

    return {
      household: rows.some((row) => row.principal === "household"),
      people: rows.flatMap((row) => {
        const userId = ctx.db.normalizeId("users", row.principal);

        return userId === null || row.level === "manage"
          ? []
          : [{ userId, role: row.level === "edit" ? "collaborator" : "viewer" }];
      }),
    };
  },
  share: async (ctx, { playlistId, userId, role }, caller) => {
    await grant(
      ctx,
      caller,
      ref(playlistId),
      { kind: "user", userId },
      role === "viewer" ? "view" : "edit",
    );

    return null;
  },
  unshare: async (ctx, { playlistId, userId }, caller) => {
    await revoke(ctx, caller, ref(playlistId), { kind: "user", userId });

    return null;
  },
  visibility: async (ctx, { playlistId, household }, caller) => {
    if (household) await grant(ctx, caller, ref(playlistId), { kind: "household" }, "view");
    else await revoke(ctx, caller, ref(playlistId), { kind: "household" });

    return null;
  },
});
