import { register } from "../../commands/photos/favorites";
import { paginateAtMost } from "../core/lib/paginate";
import { decidableRows, reachOf } from "../core/permissions/grants";
import { placesOf, views } from "./access";
import { tileOf } from "./present";

/** What one favorite reads besides its place's grants: its row, its photo, and the photo's place. */
const FAVORITE_ROW_READS = 3;

/** The most favorites one page holds. */
const PAGE_MAX = 200;

export const { list } = register({
  /**
   * The caller's favorites on the timeline or in the archive, of the places they may view now. The
   * rest keep their rows and are left out, so a page can be short: a photo restored from the trash,
   * found again in its folder, or shared again is back.
   */
  list: async (ctx, { paginationOpts }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const places = placesOf(ctx.db, reach);

    const page = await paginateAtMost(
      ctx,
      {
        table: "photoFavorites",
        index: "by_user_taken",
        where: [["userId", caller.userId]],
        order: "desc",
      },
      paginationOpts,
      Math.min(PAGE_MAX, decidableRows(reach, FAVORITE_ROW_READS)),
    );

    const tiles = await Promise.all(
      page.page.map(async ({ photoId }) => {
        const photo = await ctx.db.get(photoId);

        return photo !== null &&
          (photo.shelf === "timeline" || photo.shelf === "archive") &&
          views(caller, await places(photo.place))
          ? [await tileOf(caller, photo, true)]
          : [];
      }),
    );

    return { ...page, page: tiles.flat() };
  },
});
