import type { DomainItem } from "../../commands/access";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import type { SessionDoc } from "../core/together/access";
import { dropMember } from "../core/together/members";
import { MEMBERS_MAX } from "../core/together/model";
import { meterFrom, NO_COST } from "./budget";
import { musicStore } from "./write";
import type { MusicStore } from "./write";

export const timerFor = (store: MusicStore, userId: Id<"users">) =>
  store.unique("musicSleepTimers", (table) =>
    table.withIndex("by_user", (q) => q.eq("userId", userId)),
  );

const albumOf = async (store: MusicStore, item: DomainItem | undefined) =>
  item?.ref.type === "track" ? (await store.get("tracks", item.ref.id))?.albumId : undefined;

/**
 * The host can reach the end before a guest's engine reports it. Settle guests' timers in the
 * same transaction as natural advancement. A skip never passes through this boundary.
 * Read one timer per current guest so past memberships cannot crowd out a listener.
 */
export const leaveSleepingGuests = async (
  ctx: Pick<MutationCtx, "db">,
  session: SessionDoc,
  next: DomainItem | undefined,
) => {
  const guests = await ctx.db
    .query("togetherMembers")
    .withIndex("by_session_state", (q) => q.eq("sessionId", session._id).eq("state", "joined"))
    .take(MEMBERS_MAX);

  const store = musicStore(ctx.db, meterFrom(NO_COST));

  const timers = await Promise.all(
    guests
      .filter((member) => member.userId !== session.hostId)
      .map(async (member) => ({ member, timer: await timerFor(store, member.userId) })),
  );

  const key = session.itemEntryId ?? `start:${session._id}`;

  const [album, following] = timers.some(({ timer }) => timer?.target.mode === "album")
    ? await Promise.all([albumOf(store, session.item), albumOf(store, next)])
    : [];

  await Promise.all(
    timers.map(async ({ member, timer }) => {
      if (timer === null) return;
      const { target } = timer;

      const reached =
        target.mode === "song"
          ? target.itemKey === key
          : target.mode === "album" && target.albumId === album && album !== following;

      if (!reached) return;
      await store.deleteTimer(timer._id);

      if (member._creationTime <= timer._creationTime) await dropMember(ctx, member);
    }),
  );
};
