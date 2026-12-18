import { customSleepMinutes, SLEEP_FADE_MS } from "@lar-media/contracts/sleep-timer";
import { v } from "convex/values";

import { register } from "../../commands/music/sleep";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import type { Caller } from "../core/auth/caller";
import { playerOf, requestOf } from "../core/connect/facts";
import { isOnline, pendingRequest } from "../core/connect/playback";
import { pauseMusic } from "../core/connect/targets";
import { fail } from "../core/lib/errors";
import { requirePlayable } from "../core/permissions/items";
import { boundDevice } from "../core/sessions";
import { memberIn } from "../core/together/access";
import { pauseSession } from "../core/together/clock";
import { dropMember } from "../core/together/members";
import { meterFrom, NO_COST } from "./budget";
import { musicStore } from "./write";
import type { MusicStore } from "./write";

type Timer = Doc<"musicSleepTimers">;

type Context = Pick<MutationCtx, "db">;

const timerFor = (store: MusicStore, userId: Id<"users">) =>
  store.unique("musicSleepTimers", (table) =>
    table.withIndex("by_user", (q) => q.eq("userId", userId)),
  );

const jamOf = async (db: DatabaseReader, userId: Id<"users">) => {
  const member = await memberIn(db, userId, "music");

  if (member?.state !== "joined") return null;
  const session = await db.get(member.sessionId);

  return session?.state === "live" ? { member, session } : null;
};

type Jam = Awaited<ReturnType<typeof jamOf>>;

const sleepInJam = async (ctx: Context, { member, session }: NonNullable<Jam>) => {
  if (member.userId === session.hostId) await pauseSession(ctx, session, Date.now());
  else await dropMember(ctx, member);
};

const currentSong = async (store: MusicStore, userId: Id<"users">, jam: Jam) => {
  if (jam !== null) {
    const { item, itemEntryId, _id } = jam.session;

    return item.domain === "music" && item.ref.type === "track"
      ? { itemKey: itemEntryId ?? `start:${_id}`, trackId: item.ref.id }
      : null;
  }

  const queue = await store.first("playQueues", (table) =>
    table.withIndex("by_user", (q) => q.eq("userId", userId)),
  );

  const entry = queue?.current ? await store.get("playQueueEntries", queue.current) : null;

  return entry === null ? null : { itemKey: entry._id, trackId: entry.trackId };
};

const endTarget = async (
  ctx: Context,
  store: MusicStore,
  caller: Caller,
  mode: "song" | "album",
): Promise<Timer["target"]> => {
  const song = await currentSong(store, caller.userId, await jamOf(ctx.db, caller.userId));

  if (song === null) return fail("invalid_args", "Play a song first");
  await requirePlayable(ctx.db, caller, {
    domain: "music",
    ref: { type: "track", id: song.trackId },
  });

  if (mode === "song") return { mode, itemKey: song.itemKey };
  const track = (await store.get("tracks", song.trackId)) ?? fail("not_found", "No such track");

  return { mode, albumId: track.albumId };
};

const timed = (minutes: number | undefined): Timer["target"] => {
  if (
    minutes === undefined ||
    customSleepMinutes(Math.floor(minutes / 60), minutes % 60) === null
  ) {
    return fail("invalid_args", "Choose a whole number of minutes from 1 to 1439");
  }

  return { mode: "timed", endsAt: Date.now() + minutes * 60_000 };
};

/** The timer id fences a scheduled expiry against cancellation and replacement. */
export const expire = internalMutation({
  args: { id: v.id("musicSleepTimers") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const timer = await store.get("musicSleepTimers", id);

    if (timer?.target.mode !== "timed") return null;
    await store.deleteTimer(id);
    const jam = await jamOf(ctx.db, timer.userId);

    if (jam !== null) await sleepInJam(ctx, jam);
    else {
      const person = await ctx.db.get(timer.userId);

      if (person?.kind === "person") await pauseMusic(ctx, person, Date.now());
    }

    return null;
  },
});

export const { set, get, cancel, finish } = register({
  get: async (ctx, _args, caller) => {
    const timer = await ctx.db
      .query("musicSleepTimers")
      .withIndex("by_user", (q) => q.eq("userId", caller.userId))
      .unique();

    return timer === null ? null : { id: timer._id, target: timer.target };
  },
  set: async (ctx, { mode, minutes }, caller) => {
    if (mode !== "timed" && minutes !== undefined)
      return fail("invalid_args", "Only timed sleep takes minutes");
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const target = mode === "timed" ? timed(minutes) : await endTarget(ctx, store, caller, mode);
    const old = await timerFor(store, caller.userId);

    if (old !== null) await store.deleteTimer(old._id);
    const id = await store.insertTimer({ userId: caller.userId, target });

    if (target.mode === "timed")
      await ctx.scheduler.runAt(target.endsAt + SLEEP_FADE_MS, internal.music.sleep.expire, { id });

    return { id, target };
  },
  cancel: async (ctx, { id }, caller) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const timer = await timerFor(store, caller.userId);

    if (timer !== null && (id === undefined || timer._id === id))
      await store.deleteTimer(timer._id);

    return null;
  },
  finish: async (ctx, { id, itemKey }, caller) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const timer = await timerFor(store, caller.userId);

    if (timer?._id !== id || timer.target.mode === "timed") return false;
    const session = await ctx.db.get(caller.sessionId);
    const device = session === null ? null : boundDevice(session);

    if (device === null) return false;
    const player = await playerOf(ctx.db, device.id);

    if (
      player?.reporter !== caller.sessionId ||
      !isOnline(player, Date.now()) ||
      pendingRequest(player, await requestOf(ctx.db, device.id)) !== null
    )
      return false;
    const jam = await jamOf(ctx.db, caller.userId);
    const song = await currentSong(store, caller.userId, jam);
    const playback = player.playback;

    if (
      song?.itemKey !== itemKey ||
      playback?.item.domain !== "music" ||
      playback.item.ref.id !== song.trackId ||
      playback.session !== jam?.session._id
    )
      return false;
    const { target } = timer;

    // An owner that skipped away cancels the timer without stopping the new item or its Jam.
    const reached =
      target.mode === "song"
        ? itemKey === target.itemKey
        : (await store.get("tracks", song.trackId))?.albumId === target.albumId;

    await store.deleteTimer(id);

    if (reached && jam !== null) await sleepInJam(ctx, jam);

    return reached;
  },
});
