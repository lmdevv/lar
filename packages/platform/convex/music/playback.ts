import { register } from "../../commands/music/playback";
import { fail } from "../core/lib/errors";
import { paginateAtMost } from "../core/lib/paginate";
import { reachOf } from "../core/permissions/grants";
import { playableBy } from "../core/permissions/items";
import { trackPlayer } from "./access";
import { catalogPresenter, musicPresenter } from "./present";

const PAGE_MAX = 50;

export const { get, tracks } = register({
  get: async (ctx, { item }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const present = catalogPresenter(ctx.db, reach);

    if (item.type === "track") {
      const track = await ctx.db.get(item.id);

      if (track === null || track.missing || !(await trackPlayer(ctx.db, reach)(track))) {
        return fail("not_found", "No such track");
      }

      // A song shows with its album's header, so the album's facts come with it.
      const album = (await ctx.db.get(track.albumId)) ?? fail("not_found", "No such track");

      return {
        kind: "track" as const,
        ...(await present.albumFacts(album)),
        track: await present.trackFacts(track),
      };
    }

    if (!(await playableBy(ctx.db, reach)({ domain: "music", ref: item }))) {
      return fail("not_found", "No such album");
    }

    const album = (await ctx.db.get(item.id)) ?? fail("not_found", "No such album");

    return { kind: "album" as const, ...(await present.albumFacts(album)) };
  },
  tracks: async (ctx, { albumId, paginationOpts }, caller) => {
    const reach = await reachOf(ctx.db, caller);

    if (
      !(await playableBy(ctx.db, reach)({ domain: "music", ref: { type: "album", id: albumId } }))
    ) {
      return fail("not_found", "No such album");
    }

    const page = await paginateAtMost(
      ctx.db,
      {
        table: "tracks",
        index: "by_album",
        range: (q) => q.eq("albumId", albumId),
      },
      paginationOpts,
      PAGE_MAX,
    );

    const decide = trackPlayer(ctx.db, reach);
    const present = musicPresenter();

    const permitted = await Promise.all(
      page.page.map(async (track) =>
        !track.missing && (await decide(track)) ? [await present.trackFacts(track)] : [],
      ),
    );

    return { ...page, page: permitted.flat() };
  },
});
