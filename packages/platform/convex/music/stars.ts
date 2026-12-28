import { register } from "../../commands/music/stars";
import { fail } from "../core/lib/errors";
import { reachOf } from "../core/permissions/grants";
import { trackPlayer } from "./access";
import { personMeter, playDecider } from "./person";
import { musicStore } from "./write";

const NO_TRACK = "No such track";

export const { get, set } = register({
  get: async (ctx, { trackId }, caller) => {
    const mayPlay = trackPlayer(ctx.db, await reachOf(ctx.db, caller));
    const track = await ctx.db.get(trackId);

    if (track === null || !(await mayPlay(track))) return fail("not_found", NO_TRACK);

    const row = await ctx.db
      .query("trackStars")
      .withIndex("by_user_track", (q) => q.eq("userId", caller.userId).eq("trackId", trackId))
      .unique();

    return { stars: row?.stars ?? null };
  },
  set: async (ctx, { trackId, stars }, caller) => {
    const reach = await reachOf(ctx.db, caller);
    const store = musicStore(ctx.db, personMeter(reach));

    // Clearing needs no access: it only takes away the caller's own row, and says nothing of it.
    if (stars !== null) {
      const track = await store.get("tracks", trackId);

      const allowed =
        track !== null && (await playDecider(ctx.db, reach, store.meter).decide(track));

      if (!allowed) return fail("not_found", NO_TRACK);
    }

    // Reading the range a new row lands in makes two writes at once conflict, so one row is left.
    const row = await store.unique("trackStars", (q) =>
      q.withIndex("by_user_track", (index) =>
        index.eq("userId", caller.userId).eq("trackId", trackId),
      ),
    );

    if (stars === null) {
      if (row !== null) await store.deleteStars(row._id);
    } else if (row === null) {
      await store.insertStars({ userId: caller.userId, trackId, stars });
    } else {
      await store.setStars(row._id, stars);
    }

    return null;
  },
});
