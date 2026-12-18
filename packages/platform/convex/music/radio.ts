import { SLEEP_FADE_MS } from "@lar-media/contracts/sleep-timer";
import { v } from "convex/values";

import { register } from "../../commands/music/radio";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import { refuseKeys } from "../core/auth/caller";
import type { Caller } from "../core/auth/caller";
import { fail } from "../core/lib/errors";
import { printableWithin } from "../core/lib/names";
import { serverQuery } from "../core/lib/serverFacing";
import {
  deleteGrantsOn,
  grant,
  grantCreator,
  grantOn,
  levelOn,
  reachOf,
  requireContent,
  revoke,
  visiblePage,
} from "../core/permissions/grants";
import type { Visible } from "../core/permissions/grants";
import { can, heldScopes, principalOf, resourceOf } from "../core/permissions/policy";
import type { Principal } from "../core/permissions/policy";
import { liveSession } from "../core/sessions";
import { issuePersonalTicket } from "../core/tickets";
import { NO_COST, meterFrom } from "./budget";
import { musicStore } from "./write";
import type { MusicStore } from "./write";

type StationId = Id<"radioStations">;

type Station = Doc<"radioStations">;

type Context = Pick<MutationCtx, "db">;

const RECENT_LIMIT = 20;

const PREVIEW_MS = 10 * 60_000;

const PURGE_BATCH = 200;

const MISSING = "No such radio station";

const stationRef = (id: StationId) => ({ type: "radioStation" as const, id });

const nameOf = (name: string) =>
  printableWithin(name, 120) ??
  fail("invalid_args", "Use 1 to 120 printable characters for the station name");

const uuidOf = (uuid: string | null) =>
  uuid === null || /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(uuid)
    ? (uuid?.toLowerCase() ?? null)
    : fail("invalid_args", "Use the station UUID from Radio Browser");

const invalidAddress = () =>
  fail("invalid_args", "Use an HTTP or HTTPS station URL without credentials");

const addressOf = (text: string) => {
  if (text.length > 4096 || !/^https?:\/\//iu.test(text)) return invalidAddress();

  let url: URL;

  try {
    url = new URL(text);
  } catch {
    return invalidAddress();
  }

  if (url.username !== "" || url.password !== "" || url.href.length > 4096) return invalidAddress();

  return url.href;
};

const imageOf = (image: string | null) => {
  if (image === null) return null;

  if (
    image.length > 32 * 1024 ||
    !/^data:image\/(?:png;base64,iVBORw0KGgo|jpeg;base64,\/9j\/)[A-Za-z0-9+/]+={0,2}$/u.test(image)
  )
    return fail("invalid_args", "Use a PNG or JPEG data URL of up to 32 KiB");

  return image;
};

const requireAdult = (caller: Caller) => {
  if (caller.restrictions !== null || caller.role === "guest")
    fail("forbidden", "Only unrestricted household accounts can manage radio stations");
};

const present = async (
  db: DatabaseReader,
  caller: Caller,
  { doc, level }: Visible<"radioStation">,
) => {
  const [share, favorite, recent] = await Promise.all([
    grantOn(db, stationRef(doc._id), "household"),
    db
      .query("radioFavorites")
      .withIndex("by_station_user", (q) => q.eq("stationId", doc._id).eq("userId", caller.userId))
      .unique(),
    db
      .query("radioRecentStations")
      .withIndex("by_station_user", (q) => q.eq("stationId", doc._id).eq("userId", caller.userId))
      .unique(),
  ]);

  return {
    id: doc._id,
    name: doc.name,
    ownerId: doc.ownerId,
    stationuuid: doc.stationuuid,
    artUrl: doc.artwork ?? doc.favicon,
    shared: share !== null,
    canEdit: can(caller, "edit", resourceOf("radioStation", doc, level)).allowed,
    favorite: favorite !== null,
    lastPlayedAt: recent?.playedAt ?? null,
  };
};

const playable = async (
  db: DatabaseReader,
  principal: Principal,
  id: StationId,
): Promise<Station | null> => {
  if (principal.kind !== "person" || principal.role === "guest") return null;
  const station = await db.get(id);

  if (station === null) return null;

  // A preview has no grants, so it cannot enter a list or be shared via the generic commands.
  if (station.previewUntil !== null)
    return station.ownerId === principal.userId &&
      station.previewUntil > Date.now() &&
      principal.restrictions === null &&
      principal.scopes.includes("music:play")
      ? station
      : null;

  const level = await levelOn(db, await reachOf(db, principal), stationRef(id));

  return can(principal, "play", resourceOf("radioStation", station, level)).allowed
    ? station
    : null;
};

/** Only the media service may resolve a radio ticket to a source. The watch ends at the earliest deadline. */
export const access = serverQuery({
  args: { stationId: v.string(), userId: v.string(), sessionId: v.string() },
  returns: v.union(
    v.object({
      state: v.literal("live"),
      url: v.string(),
      endsAt: v.number(),
      checkedAt: v.number(),
    }),
    v.object({ state: v.literal("ended") }),
  ),
  handler: async ({ db }, args) => {
    const ended = { state: "ended" } as const;
    const sessionId = db.normalizeId("authSessions", args.sessionId);
    const stationId = db.normalizeId("radioStations", args.stationId);

    if (sessionId === null || stationId === null) return ended;
    const checkedAt = Date.now();
    const live = await liveSession(db, sessionId, checkedAt);

    if (live === null || live.session.userId !== args.userId || live.session.kind === "guest")
      return ended;

    const principal = principalOf(live.user, heldScopes(live.session, live.user));
    const station = await playable(db, principal, stationId);

    if (station === null) return ended;

    const timer = await db
      .query("musicSleepTimers")
      .withIndex("by_user", (q) => q.eq("userId", principal.userId))
      .unique();

    const endsAt = Math.min(
      live.session.expirationTime,
      station.previewUntil ?? Infinity,
      timer?.target.mode === "timed" ? timer.target.endsAt + SLEEP_FADE_MS : Infinity,
    );

    return { state: "live" as const, url: station.url, endsAt, checkedAt };
  },
});

const recordStation = async (store: MusicStore, userId: Id<"users">, stationId: StationId) => {
  const previous = await store.take(
    "radioRecentStations",
    (table) => table.withIndex("by_user_played", (q) => q.eq("userId", userId)),
    RECENT_LIMIT,
  );

  const drop =
    previous.find((entry) => entry.stationId === stationId) ??
    (previous.length === RECENT_LIMIT ? previous[0] : undefined);

  if (drop !== undefined) await store.deleteRecentStation(drop._id);
  await store.insertRecentStation({ userId, stationId, playedAt: Date.now() });
};

const ticketFor = async (
  ctx: Context,
  caller: Caller,
  stationId: StationId,
  mode: "test" | "play",
) => {
  const station = (await playable(ctx.db, caller, stationId)) ?? fail("not_found", MISSING);

  const issued = await issuePersonalTicket(ctx, caller, {
    resource: { kind: mode === "play" ? "radio" : "radiotest", id: stationId },
    purpose: "play",
    playback: crypto.randomUUID(),
  });

  if (mode === "play" && station.previewUntil === null)
    await recordStation(musicStore(ctx.db, meterFrom(NO_COST)), caller.userId, stationId);

  return { stationId, ...issued };
};

/** One preview per person. An expiry for a replaced preview cannot remove its replacement. */
export const expire = internalMutation({
  args: { stationId: v.id("radioStations") },
  returns: v.null(),
  handler: async (ctx, { stationId }) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const station = await store.get("radioStations", stationId);

    if (station !== null && station.previewUntil !== null && station.previewUntil <= Date.now())
      await store.deleteStation(stationId);

    return null;
  },
});

/** Removing a station hides it immediately. Clean up each listener's rows in bounded batches. */
export const purge = internalMutation({
  args: { stationId: v.id("radioStations") },
  returns: v.null(),
  handler: async (ctx, { stationId }) => {
    const store = musicStore(ctx.db, meterFrom(NO_COST));

    const favorites = await store.take(
      "radioFavorites",
      (table) => table.withIndex("by_station_user", (q) => q.eq("stationId", stationId)),
      PURGE_BATCH,
    );

    const recent = await store.take(
      "radioRecentStations",
      (table) => table.withIndex("by_station_user", (q) => q.eq("stationId", stationId)),
      PURGE_BATCH,
    );

    await Promise.all(favorites.map((row) => store.deleteFavorite(row._id)));
    await Promise.all(recent.map((row) => store.deleteRecentStation(row._id)));

    if (favorites.length === PURGE_BATCH || recent.length === PURGE_BATCH)
      await ctx.scheduler.runAfter(0, internal.music.radio.purge, { stationId });

    return null;
  },
});

/** Station commands keep upstream addresses private and radio activity outside song history. */
export const { create, update, remove, share, list, get, play, test, favorite, recent } = register({
  create: async (ctx, args, caller) => {
    requireAdult(caller);
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const stationuuid = uuidOf(args.stationuuid ?? null);
    const previewUntil = args.preview === true ? Date.now() + PREVIEW_MS : null;

    if (args.shared === true) refuseKeys(caller);

    if (previewUntil !== null) {
      if (stationuuid === null || args.shared === true)
        return fail("invalid_args", "Only private directory stations can be previewed");

      const old = await store.unique("radioStations", (table) =>
        table.withIndex("by_owner_preview", (q) =>
          q.eq("ownerId", caller.userId).gt("previewUntil", null),
        ),
      );

      if (old !== null) await store.deleteStation(old._id);
    }

    const stationId = await store.insertStation({
      ownerId: caller.userId,
      name: nameOf(args.name),
      url: addressOf(args.url),
      artwork: imageOf(args.artwork ?? null),
      favicon: imageOf(args.favicon ?? null),
      stationuuid,
      previewUntil,
    });

    if (previewUntil !== null)
      await ctx.scheduler.runAt(previewUntil, internal.music.radio.expire, { stationId });
    else {
      const ref = stationRef(stationId);
      await grantCreator(ctx, ref, caller.userId);

      if (args.shared === true) await grant(ctx, caller, ref, { kind: "household" }, "view");
    }

    return { stationId };
  },
  share: async (ctx, { stationId, access: permission }, caller) => {
    requireAdult(caller);
    const ref = stationRef(stationId);

    if (permission === "private") await revoke(ctx, caller, ref, { kind: "household" });
    else await grant(ctx, caller, ref, { kind: "household" }, permission);

    return null;
  },
  update: async (ctx, args, caller) => {
    requireAdult(caller);
    const { doc: station } = await requireContent(ctx, caller, "edit", stationRef(args.stationId));
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    await store.updateStation(station._id, {
      name: args.name === undefined ? station.name : nameOf(args.name),
      url: args.url === undefined ? station.url : addressOf(args.url),
      stationuuid: args.stationuuid === undefined ? station.stationuuid : uuidOf(args.stationuuid),
      artwork: args.artwork === undefined ? station.artwork : imageOf(args.artwork),
      favicon: args.favicon === undefined ? station.favicon : imageOf(args.favicon),
    });

    return null;
  },
  remove: async (ctx, { stationId }, caller) => {
    requireAdult(caller);
    await requireContent(ctx, caller, "edit", stationRef(stationId));
    await deleteGrantsOn(ctx, stationRef(stationId));
    await musicStore(ctx.db, meterFrom(NO_COST)).deleteStation(stationId);
    await ctx.scheduler.runAfter(0, internal.music.radio.purge, { stationId });

    return null;
  },
  get: async (ctx, { stationId }, caller) =>
    present(ctx.db, caller, await requireContent(ctx, caller, "view", stationRef(stationId))),
  list: async (ctx, { paginationOpts }, caller) => {
    // Each summary reads the station, household grant, favorite and recent row.
    // At 100 stations the two embedded pictures per row stay under 7 MiB together.
    const rows = await visiblePage(ctx, caller, "radioStation", paginationOpts, 4, 100);

    return {
      ...rows,
      page: await Promise.all(rows.page.map((row) => present(ctx.db, caller, row))),
    };
  },
  favorite: async (ctx, { stationId, favorite: wanted }, caller) => {
    await requireContent(ctx, caller, "play", stationRef(stationId));
    const store = musicStore(ctx.db, meterFrom(NO_COST));
    const userId = caller.userId;

    const current = await store.unique("radioFavorites", (table) =>
      table.withIndex("by_station_user", (q) => q.eq("stationId", stationId).eq("userId", userId)),
    );

    if (wanted && current === null) await store.insertFavorite({ userId, stationId });

    if (!wanted && current !== null) await store.deleteFavorite(current._id);

    return null;
  },
  recent: async (ctx, _args, caller) => {
    const reach = await reachOf(ctx.db, caller);

    const rows = await ctx.db
      .query("radioRecentStations")
      .withIndex("by_user_played", (q) => q.eq("userId", caller.userId))
      .order("desc")
      .take(RECENT_LIMIT);

    const found = await Promise.all(
      rows.map(async ({ stationId }) => {
        const doc = await ctx.db.get(stationId);
        const level = await levelOn(ctx.db, reach, stationRef(stationId));

        if (
          doc === null ||
          level === null ||
          !can(caller, "view", resourceOf("radioStation", doc, level)).allowed
        )
          return [];

        return [await present(ctx.db, caller, { doc, level })];
      }),
    );

    return found.flat();
  },
  play: async (ctx, { stationId }, caller) => ({
    ...(await ticketFor(ctx, caller, stationId, "play")),
    streamPath: `/media/radio/${stationId}/stream`,
    metadataPath: `/media/radio/${stationId}/metadata`,
  }),
  test: async (ctx, { stationId }, caller) => ({
    ...(await ticketFor(ctx, caller, stationId, "test")),
    testPath: `/media/radio/${stationId}/test`,
  }),
});
