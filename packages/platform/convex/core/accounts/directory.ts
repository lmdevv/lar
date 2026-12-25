import { register } from "../../../commands/core/accounts/directory";
import { GUEST_KEYS_FROM } from "../guests/model";
import { paginate } from "../lib/paginate";
import { requireServer } from "../permissions/authorize";
import { isSuspended } from "../permissions/policy";

/**
 * The household by name, for picking whom to share with, for anyone who can share. Each active
 * person's id, the name they go by, and their role; never suspended accounts, emails,
 * restrictions, or guests a link let in. The caller is left out of their own list.
 */
export const { list } = register({
  list: async (ctx, { paginationOpts }, caller) => {
    requireServer(caller, "seePeople");

    const page = await paginate(
      ctx.db,
      {
        table: "users",
        index: "by_kind_username_key",
        range: (q) => q.eq("kind", "person").lt("usernameKey", GUEST_KEYS_FROM),
      },
      paginationOpts,
    );

    return {
      ...page,
      page: page.page.flatMap((user) =>
        user.kind === "person" && user._id !== caller.userId && !isSuspended(user)
          ? [{ userId: user._id, name: user.displayName ?? user.username, role: user.role }]
          : [],
      ),
    };
  },
});
