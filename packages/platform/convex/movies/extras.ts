import { register } from "../../commands/movies/extras";
import { paginateAtMost } from "../core/lib/paginate";
import { fail } from "../core/lib/errors";
import { mayActOnTitle, requireTitle } from "./access";
import { DOCUMENT_BYTES } from "./fit";
import { patchMediaFile } from "./write";

/** Reserve half the read budget for the parent and its access checks. */
const PAGE_MAX = Math.floor((8 * 1024 * 1024) / DOCUMENT_BYTES.mediaFiles);

export const { list, edit } = register({
  list: async (ctx, { titleId, seasonNumber, paginationOpts }, caller) => {
    await requireTitle(ctx.db, caller, "view", titleId);
    const canEdit = await mayActOnTitle(ctx.db, caller, "edit", titleId);

    const files = await paginateAtMost(
      ctx,
      {
        table: "mediaFiles",
        index: "by_title_extra",
        where: [
          ["titleId", titleId],
          ["episodeId", null],
          ["missing", false],
        ],
      },
      paginationOpts,
      PAGE_MAX,
    );

    const page = files.page.flatMap(({ _id, extra }) =>
      !extra ||
      (extra.hidden && !canEdit) ||
      (seasonNumber !== undefined && extra.seasonNumber !== seasonNumber)
        ? []
        : [{ fileId: _id, ...extra, canEdit }],
    );

    return { ...files, page };
  },
  edit: async (ctx, { titleId, fileId, title, order, kind, hidden }, caller) => {
    await requireTitle(ctx.db, caller, "edit", titleId);
    const file = await ctx.db.get(fileId);

    if (!file?.extra || file.titleId !== titleId || file.missing)
      return fail("not_found", "No such extra");
    const name = title?.trim() ?? file.extra.title;

    if (!name || name.length > 255)
      return fail("invalid_args", "Use a title of 1 to 255 characters");

    if (order !== undefined && !Number.isSafeInteger(order))
      return fail("invalid_args", "Use a whole number for the order");
    await patchMediaFile(ctx.db, file, {
      extra: {
        ...file.extra,
        title: name,
        order: order ?? file.extra.order,
        kind: kind ?? file.extra.kind,
        hidden: hidden ?? file.extra.hidden,
      },
    });

    return null;
  },
});
