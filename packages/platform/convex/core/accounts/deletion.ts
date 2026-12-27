import { v } from "convex/values";

import type { ResourceType } from "../../../commands/access";
import { playableDomain } from "../../../commands/scopes";
import type { PlayableDomain } from "../../../commands/scopes";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { internalMutation } from "../../_generated/server";
import type { DatabaseReader, MutationCtx } from "../../_generated/server";
import { purgeOwnedVideoPlaylistStep, purgeUserMoviesBatch } from "../../movies/accountCleanup";
import {
  purgeOwnedPlaylistStep,
  purgeOwnedStationStep,
  purgeUserMusicBatch,
  transferOwnedPlaylist,
  transferOwnedStation,
} from "../../music/accountCleanup";
import { purgeUserPhotosBatch } from "../../photos/accountCleanup";
import { purgeUserDownloadsBatch } from "../downloads";
import { inOrder } from "../lib/inOrder";
import { signInLimit } from "../lib/passwords";
import { GROUPS_PER_USER_MAX, grantsOn } from "../permissions/grants";
import { isSuspended } from "../permissions/policy";
import type { PersonDoc } from "../permissions/policy";
import { memberIn } from "../together/access";
import { dropMember } from "../together/members";
import { endSession as endTogetherSession } from "../together/sessions";
import { accountDeletionStages } from "./model";
import type { AccountDeletionStage } from "./model";

const BATCH_SIZE = 100;

const GRANTS_BATCH = 20;

const LOOKUP_CHUNK = 16;

const GUESTS_PER_CALL = 4;

const STALLED_AFTER_MS = 5 * 60 * 1000;

const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type CleanupCtx = Pick<MutationCtx, "db" | "scheduler">;

interface StageResult {
  readonly cleaned: number;
  readonly done: boolean;
}

const nextStage = (stage: AccountDeletionStage): AccountDeletionStage => {
  const index = accountDeletionStages.indexOf(stage);

  return accountDeletionStages[index + 1] ?? "done";
};

const ownerIdOf = async (db: DatabaseReader): Promise<Id<"users"> | null> => {
  const owner = await db
    .query("users")
    .withIndex("by_role", (q) => q.eq("role", "owner"))
    .unique();

  return owner?.kind === "person" ? owner._id : null;
};

const evictDomainPresence = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
  domain: PlayableDomain,
): Promise<number> => {
  const member = await memberIn(ctx.db, userId, domain);

  if (member === null) return 0;

  const session = await ctx.db.get(member.sessionId);

  if (session?.state === "live" && session.hostId === userId) {
    await endTogetherSession(ctx, session, "host-left");
  }

  await dropMember(ctx, member);

  return 1;
};

const clearHeldTilesBatch = async (
  db: MutationCtx["db"],
  userId: Id<"users">,
  beforeGeneration?: number,
): Promise<StageResult> => {
  const held = await db
    .query("devices")
    .withIndex("by_tile_user", (q) => q.eq("tile.userId", userId))
    .take(BATCH_SIZE);

  const staleFlags = await Promise.all(
    held.map(async (device) => {
      if (device.mode !== "shared" || device.tile?.userId !== userId) return false;

      if (beforeGeneration === undefined) return true;

      const session = await db.get(device.tile.sessionId);

      return session === null || session.generation < beforeGeneration;
    }),
  );

  const stale = held.filter((_device, index) => staleFlags[index] === true);

  await Promise.all(stale.map((device) => db.patch(device._id, { tile: null })));

  return { cleaned: stale.length, done: stale.length === 0 || held.length < BATCH_SIZE };
};

/**
 * Clears remaining shared-device tile slots held by a suspended or deleted user. When
 * `beforeGeneration` is set (suspension), only tiles opened before that generation are cleared so
 * a tile opened after reactivation stays intact while stale holds past `BATCH_SIZE` still drain.
 */
export const clearHeldTiles = internalMutation({
  args: { userId: v.id("users"), beforeGeneration: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { userId, beforeGeneration }) => {
    const result = await clearHeldTilesBatch(ctx.db, userId, beforeGeneration);

    if (!result.done) {
      await ctx.scheduler.runAfter(
        0,
        internal.core.accounts.deletion.clearHeldTiles,
        beforeGeneration === undefined ? { userId } : { userId, beforeGeneration },
      );
    }

    return null;
  },
});

/**
 * Ends any live group sessions hosted by `userId`, drops their group-session memberships, and
 * clears shared-device tile slots they hold via `by_tile_user` (scheduling bounded follow-up if
 * more than `BATCH_SIZE` devices were held). Tile sessions themselves are already invalidated by
 * `sessionGeneration` bump on suspend or user-row removal on delete, so no unbounded refresh-token
 * scan runs here.
 */
export const evictLivePresence = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
  beforeGeneration?: number,
): Promise<number> => {
  const [domainCounts, tiles] = await Promise.all([
    Promise.all(
      playableDomain.members.map(({ value: domain }) => evictDomainPresence(ctx, userId, domain)),
    ),
    clearHeldTilesBatch(ctx.db, userId, beforeGeneration),
  ]);

  if (!tiles.done) {
    await ctx.scheduler.runAfter(
      0,
      internal.core.accounts.deletion.clearHeldTiles,
      beforeGeneration === undefined ? { userId } : { userId, beforeGeneration },
    );
  }

  return domainCounts.reduce((sum, count) => sum + count, 0) + tiles.cleaned;
};

const deleteKnownRateLimits = async (db: MutationCtx["db"], user: PersonDoc): Promise<number> => {
  const identifiers = [
    signInLimit(user.usernameKey).identifier,
    `unlock:${user._id}`,
    `deviceGrants:${user._id}`,
    `devices:${user._id}`,
    `together-create:${user._id}`,
    `together-join:${user._id}`,
    `guest-links:${user._id}`,
  ];

  const rows = await Promise.all(
    identifiers.map(async (identifier) =>
      db
        .query("rateLimits")
        .withIndex("by_identifier", (q) => q.eq("identifier", identifier))
        .unique(),
    ),
  );

  const found = rows.flatMap((row) => (row === null ? [] : [row]));

  await Promise.all(found.map((row) => db.delete(row._id)));

  return found.length;
};

/**
 * Atomically removes the user row and small bounded core records, evicts live presence, records
 * a durable `accountDeletions` run, and schedules the bounded cleanup stages.
 */
export const beginAccountDeletion = async (
  ctx: CleanupCtx,
  target: PersonDoc,
): Promise<Id<"accountDeletions">> => {
  const now = Date.now();
  const userId = target._id;

  await ctx.db.delete(userId);

  const [passwords, unlockCodes, settings, memberships] = await Promise.all([
    ctx.db
      .query("passwords")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(4),
    ctx.db
      .query("unlockCodes")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(4),
    ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(4),
    ctx.db
      .query("groupMembers")
      .withIndex("by_user_group", (q) => q.eq("userId", userId))
      .take(GROUPS_PER_USER_MAX),
  ]);

  const immediateRows = [...passwords, ...unlockCodes, ...settings, ...memberships];

  await Promise.all(immediateRows.map((row) => ctx.db.delete(row._id)));

  const [rateLimitsCleaned, presenceCleaned] = await Promise.all([
    deleteKnownRateLimits(ctx.db, target),
    evictLivePresence(ctx, userId),
  ]);

  const deletionId = await ctx.db.insert("accountDeletions", {
    userId,
    startedAt: now,
    stage: "authSessions",
    cleaned: 1 + immediateRows.length + rateLimitsCleaned + presenceCleaned,
    updatedAt: now,
  });

  const scheduledId = await ctx.scheduler.runAfter(0, internal.core.accounts.deletion.step, {
    deletionId,
  });

  await ctx.db.patch(deletionId, { scheduledId });

  return deletionId;
};

/**
 * Drains `authRefreshTokens` inline for each remaining `authSessions` row of `userId` before
 * deleting that session, keeping total deletes within `budget`. Refresh tokens belonging to
 * sessions already deleted earlier (for example, previously revoked keys or grants) age out via
 * the hourly expiry sweep.
 */
const drainUserSessions = async (
  db: MutationCtx["db"],
  userId: Id<"users">,
  budget: number,
): Promise<StageResult> => {
  const sessions = await db
    .query("authSessions")
    .withIndex("userId", (q) => q.eq("userId", userId))
    .take(budget);

  if (sessions.length === 0) return { cleaned: 0, done: true };

  const state = { cleaned: 0, remaining: budget, done: sessions.length < budget };

  await inOrder(sessions, async (session) => {
    if (state.remaining <= 0) {
      state.done = false;

      return;
    }

    const tokens = await db
      .query("authRefreshTokens")
      .withIndex("sessionId", (q) => q.eq("sessionId", session._id))
      .take(state.remaining);

    await Promise.all(tokens.map((token) => db.delete(token._id)));
    state.cleaned += tokens.length;
    state.remaining -= tokens.length;

    if (state.remaining <= 0) {
      state.done = false;

      return;
    }

    await db.delete(session._id);
    state.cleaned += 1;
    state.remaining -= 1;
  });

  return { cleaned: state.cleaned, done: state.done };
};

const purgeSessionsStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const tiles = await clearHeldTilesBatch(ctx.db, userId);

  if (!tiles.done) return tiles;

  const sessions = await drainUserSessions(ctx.db, userId, BATCH_SIZE);

  return { cleaned: tiles.cleaned + sessions.cleaned, done: sessions.done };
};

const purgeRows = async (
  db: MutationCtx["db"],
  rows: ReadonlyArray<{
    readonly _id: Id<
      | "apiKeys"
      | "deviceGrants"
      | "invites"
      | "resetLinks"
      | "tileApprovals"
      | "unlockStrikes"
      | "deviceSettings"
    >;
  }>,
  limit: number,
): Promise<StageResult> => {
  await Promise.all(rows.map((row) => db.delete(row._id)));

  return { cleaned: rows.length, done: rows.length < limit };
};

const purgeDualRows = async <Table extends "invites" | "resetLinks">(
  db: MutationCtx["db"],
  left: ReadonlyArray<{ readonly _id: Id<Table> }>,
  right: ReadonlyArray<{ readonly _id: Id<Table> }>,
): Promise<StageResult> => {
  const ids = [...new Set([...left, ...right].map((row) => row._id))];

  await Promise.all(ids.map((id) => db.delete(id)));

  return { cleaned: ids.length, done: left.length < BATCH_SIZE && right.length < BATCH_SIZE };
};

const purgeDownloadsStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const cleaned = await purgeUserDownloadsBatch(ctx, userId, BATCH_SIZE);

  return { cleaned, done: cleaned < BATCH_SIZE };
};

const deleteGuestAccount = async (ctx: CleanupCtx, guestId: Id<"users">): Promise<StageResult> => {
  const [sessions, settings, userSettings] = await Promise.all([
    drainUserSessions(ctx.db, guestId, BATCH_SIZE),
    ctx.db
      .query("deviceSettings")
      .withIndex("by_user", (q) => q.eq("userId", guestId))
      .take(BATCH_SIZE),
    ctx.db
      .query("userSettings")
      .withIndex("by_user", (q) => q.eq("userId", guestId))
      .take(4),
  ]);

  await Promise.all([
    ...settings.map((row) => ctx.db.delete(row._id)),
    ...userSettings.map((row) => ctx.db.delete(row._id)),
    ...playableDomain.members.map(async ({ value: domain }) => {
      const member = await memberIn(ctx.db, guestId, domain);

      if (member !== null) await dropMember(ctx, member);
    }),
  ]);

  const movies = await purgeUserMoviesBatch(ctx, guestId);
  const music = await purgeUserMusicBatch(ctx, guestId);
  const photos = await purgeUserPhotosBatch(ctx, guestId);

  const allCleared =
    sessions.done && settings.length < BATCH_SIZE && movies.done && music.done && photos.done;

  const baseCleaned =
    sessions.cleaned + settings.length + userSettings.length + movies.cleaned + music.cleaned;

  if (!allCleared) return { cleaned: baseCleaned, done: false };

  await ctx.db.delete(guestId);

  return { cleaned: baseCleaned + 1, done: true };
};

const purgeShareLinksStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const links = await ctx.db
    .query("shareLinks")
    .withIndex("by_maker", (q) => q.eq("maker", userId))
    .take(10);

  if (links.length === 0) return { cleaned: 0, done: true };

  const state = { cleaned: 0, guestsProcessed: 0, stoppedEarly: false };

  await inOrder(links, async (link) => {
    if (state.stoppedEarly) return;

    const remaining = GUESTS_PER_CALL - state.guestsProcessed;

    if (remaining <= 0) {
      state.stoppedEarly = true;

      return;
    }

    const guests = await ctx.db
      .query("users")
      .withIndex("by_link", (q) => q.eq("link", link._id))
      .take(remaining);

    const guestResults = await Promise.all(
      guests.map((guest) => deleteGuestAccount(ctx, guest._id)),
    );

    state.cleaned += guestResults.reduce((sum, result) => sum + result.cleaned, 0);
    state.guestsProcessed += guests.length;

    if (guests.length === remaining || guestResults.some((result) => !result.done)) {
      state.stoppedEarly = true;

      return;
    }

    const linkLimit = await ctx.db
      .query("rateLimits")
      .withIndex("by_identifier", (q) => q.eq("identifier", `guest-open:${link._id}`))
      .unique();

    if (linkLimit !== null) {
      await ctx.db.delete(linkLimit._id);
      state.cleaned += 1;
    }

    await ctx.db.delete(link._id);
    state.cleaned += 1;
  });

  return { cleaned: state.cleaned, done: !state.stoppedEarly && links.length < 10 };
};

interface Successor {
  readonly userId: Id<"users">;
  readonly existingGrant: Doc<"grants"> | null;
}

const chunksOf = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> => {
  const chunks: Array<ReadonlyArray<T>> = [];

  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }

  return chunks;
};

interface SuccessorSearch {
  active: Successor | null;
  suspended: Successor | null;
}

/**
 * Scans `grants` in order in bounded chunks, returning the first active household person and the
 * first suspended household person encountered before an active match stops the scan.
 */
const scanHouseholdGrantees = async (
  db: DatabaseReader,
  grants: ReadonlyArray<Doc<"grants">>,
): Promise<SuccessorSearch> => {
  const found: SuccessorSearch = {
    active: null,
    suspended: null,
  };

  await inOrder(chunksOf(grants, LOOKUP_CHUNK), async (chunk) => {
    if (found.active !== null) return;

    const loaded = await Promise.all(
      chunk.map(async (row) => {
        const candidateId = db.normalizeId("users", row.principal);

        if (candidateId === null) return null;

        const user = await db.get(candidateId);

        return user?.kind === "person" && user.role !== "guest"
          ? { grant: row, user, active: !isSuspended(user) }
          : null;
      }),
    );

    const active = loaded.find((entry) => entry !== null && entry.active);

    if (active !== undefined && active !== null) {
      found.active = { userId: active.user._id, existingGrant: active.grant };

      return;
    }

    if (found.suspended === null) {
      const suspended = loaded.find((entry) => entry !== null);

      if (suspended !== undefined) {
        found.suspended = { userId: suspended.user._id, existingGrant: suspended.grant };
      }
    }
  });

  return found;
};

/**
 * Picks a successor for a sole-managed shared resource:
 * 1. Active collaborator (`edit`, then `view`).
 * 2. On non-household shares, a suspended collaborator (keeping private shares invisible to the
 *    server owner per ADR 0005).
 * 3. On household shares, the server owner (falling back to a suspended collaborator only if no
 *    owner row exists).
 */
const pickSharedSuccessor = async (
  db: DatabaseReader,
  otherGrants: ReadonlyArray<Doc<"grants">>,
  hasHousehold: boolean,
): Promise<Successor | null> => {
  const prioritized = [
    ...otherGrants.filter((row) => row.principal !== "household" && row.level === "edit"),
    ...otherGrants.filter((row) => row.principal !== "household" && row.level === "view"),
  ];

  const found = await scanHouseholdGrantees(db, prioritized);

  if (found.active !== null) return found.active;

  if (found.suspended !== null && !hasHousehold) return found.suspended;

  const ownerId = await ownerIdOf(db);

  if (ownerId !== null) {
    const ownerGrant = otherGrants.find((row) => row.principal === ownerId) ?? null;

    return { userId: ownerId, existingGrant: ownerGrant };
  }

  return found.suspended;
};

const ensureManageGrant = async (
  db: MutationCtx["db"],
  grant: Doc<"grants">,
  successorId: Id<"users">,
  existingGrant: Doc<"grants"> | null,
): Promise<void> => {
  if (existingGrant !== null) {
    if (existingGrant.level !== "manage") {
      await db.patch(existingGrant._id, { level: "manage" });
    }
  } else {
    await db.insert("grants", {
      resourceType: grant.resourceType,
      resourceId: grant.resourceId,
      principal: successorId,
      level: "manage",
    });
  }
};

type ManagedResource =
  | { readonly type: "library"; readonly id: Id<"libraries"> }
  | { readonly type: "playlist"; readonly id: Id<"playlists"> }
  | { readonly type: "videoPlaylist"; readonly id: Id<"videoPlaylists"> }
  | { readonly type: "radioStation"; readonly id: Id<"radioStations"> };

/** The resource types that go with their owner, in the `photos` stage, and to no one else. */
type OwnersAlone = "photoVault" | "photoAlbum";

/**
 * Reads what a grant is on, for every resource type someone may take over: a new one fails to
 * compile here.
 */
const managedReaders = {
  library: (db: DatabaseReader, raw: string) => {
    const id = db.normalizeId("libraries", raw);

    return id === null ? null : { type: "library", id };
  },
  playlist: (db: DatabaseReader, raw: string) => {
    const id = db.normalizeId("playlists", raw);

    return id === null ? null : { type: "playlist", id };
  },
  videoPlaylist: (db: DatabaseReader, raw: string) => {
    const id = db.normalizeId("videoPlaylists", raw);

    return id === null ? null : { type: "videoPlaylist", id };
  },
  radioStation: (db: DatabaseReader, raw: string) => {
    const id = db.normalizeId("radioStations", raw);

    return id === null ? null : { type: "radioStation", id };
  },
} satisfies {
  readonly [Type in Exclude<ResourceType, OwnersAlone>]: (
    db: DatabaseReader,
    raw: string,
  ) => Extract<ManagedResource, { readonly type: Type }> | null;
};

/**
 * Deletes a private resource's non-manage grants and child rows in bounded steps, removing the
 * user's `manage` grant only once the resource itself is completely gone so retries resume cleanly.
 */
const purgeResourceGrantsBatch = async (
  ctx: CleanupCtx,
  grant: Doc<"grants">,
  otherGrants: ReadonlyArray<Doc<"grants">>,
  purgeResourceStep: () => Promise<StageResult>,
): Promise<StageResult> => {
  if (otherGrants.length > 0) {
    const batch = otherGrants.slice(0, BATCH_SIZE);

    await Promise.all(batch.map((row) => ctx.db.delete(row._id)));

    if (otherGrants.length > BATCH_SIZE) return { cleaned: batch.length, done: false };
  }

  const removed = await purgeResourceStep();

  if (!removed.done) return { cleaned: otherGrants.length + removed.cleaned, done: false };

  await ctx.db.delete(grant._id);

  return { cleaned: otherGrants.length + removed.cleaned + 1, done: true };
};

const handleManagedGrant = async (ctx: CleanupCtx, grant: Doc<"grants">): Promise<StageResult> => {
  // Only its owner takes a vault or an album with them, and the `photos` stage finds it by that.
  // This grant goes alone, whoever's it is on, and is not counted: an admin reads the count.
  const { resourceType } = grant;

  if (resourceType === "photoVault" || resourceType === "photoAlbum") {
    await ctx.db.delete(grant._id);

    return { cleaned: 0, done: true };
  }

  const ref = managedReaders[resourceType](ctx.db, grant.resourceId);
  const doc = ref === null ? null : await ctx.db.get(ref.id);

  if (ref === null || doc === null) {
    await ctx.db.delete(grant._id);

    return { cleaned: 1, done: true };
  }

  const allGrants = await grantsOn(ctx.db, ref);
  const otherGrants = allGrants.filter((row) => row._id !== grant._id);

  const otherManagers = otherGrants.filter(
    (row) => row.level === "manage" && row.principal !== "household",
  );

  const existingManager = (await scanHouseholdGrantees(ctx.db, otherManagers)).active;

  if (existingManager !== null) {
    if (ref.type === "playlist") await transferOwnedPlaylist(ctx, ref.id, existingManager.userId);
    else if (ref.type === "radioStation") {
      await transferOwnedStation(ctx, ref.id, existingManager.userId);
    }

    await ctx.db.delete(grant._id);

    return { cleaned: 1, done: true };
  }

  // Sole manager of a library: always preserve the library and transfer management to the owner.
  if (ref.type === "library") {
    const ownerId = await ownerIdOf(ctx.db);

    if (ownerId !== null) {
      const ownerGrant = otherGrants.find((row) => row.principal === ownerId) ?? null;

      await ensureManageGrant(ctx.db, grant, ownerId, ownerGrant);
    }

    await ctx.db.delete(grant._id);

    return { cleaned: 1, done: true };
  }

  const hasHousehold = otherGrants.some((row) => row.principal === "household");

  // Radio station: shared (household) stations transfer to the owner; private or preview stations delete.
  if (ref.type === "radioStation") {
    if (hasHousehold && "previewUntil" in doc && doc.previewUntil === null) {
      const ownerId = await ownerIdOf(ctx.db);

      if (ownerId !== null) {
        const ownerGrant = otherGrants.find((row) => row.principal === ownerId) ?? null;

        await ensureManageGrant(ctx.db, grant, ownerId, ownerGrant);
        await transferOwnedStation(ctx, ref.id, ownerId);
        await ctx.db.delete(grant._id);

        return { cleaned: 1, done: true };
      }
    }

    return purgeResourceGrantsBatch(ctx, grant, otherGrants, () =>
      purgeOwnedStationStep(ctx, ref.id),
    );
  }

  const successor =
    !hasHousehold && otherGrants.length === 0
      ? null
      : await pickSharedSuccessor(ctx.db, otherGrants, hasHousehold);

  const sharedWithSomeoneElse =
    hasHousehold || (successor !== null && successor.existingGrant !== null);

  if (sharedWithSomeoneElse && successor !== null) {
    await ensureManageGrant(ctx.db, grant, successor.userId, successor.existingGrant);

    if (ref.type === "playlist") await transferOwnedPlaylist(ctx, ref.id, successor.userId);

    await ctx.db.delete(grant._id);

    return { cleaned: 1, done: true };
  }

  return purgeResourceGrantsBatch(ctx, grant, otherGrants, () =>
    ref.type === "playlist"
      ? purgeOwnedPlaylistStep(ctx, ref.id)
      : purgeOwnedVideoPlaylistStep(ctx, ref.id),
  );
};

const purgeGrantsStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const rows = await ctx.db
    .query("grants")
    .withIndex("by_principal_resource", (q) => q.eq("principal", userId))
    .take(GRANTS_BATCH);

  if (rows.length === 0) return { cleaned: 0, done: true };

  const nonManage = rows.filter((row) => row.level !== "manage");

  if (nonManage.length > 0) {
    await Promise.all(nonManage.map((row) => ctx.db.delete(row._id)));

    return {
      cleaned: nonManage.filter(
        ({ resourceType }) => resourceType !== "photoVault" && resourceType !== "photoAlbum",
      ).length,
      done: nonManage.length === rows.length && rows.length < GRANTS_BATCH,
    };
  }

  const [firstManage] = rows;

  if (firstManage === undefined) return { cleaned: 0, done: true };

  const result = await handleManagedGrant(ctx, firstManage);

  return { cleaned: result.cleaned, done: result.done && rows.length === 1 };
};

type ActiveStage = Exclude<AccountDeletionStage, "done">;

const stageRunners: Readonly<
  Record<ActiveStage, (ctx: CleanupCtx, userId: Id<"users">) => Promise<StageResult>>
> = {
  authSessions: purgeSessionsStage,
  apiKeys: async (ctx, userId) =>
    purgeRows(
      ctx.db,
      await ctx.db
        .query("apiKeys")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH_SIZE),
      BATCH_SIZE,
    ),
  deviceGrants: async (ctx, userId) =>
    purgeRows(
      ctx.db,
      await ctx.db
        .query("deviceGrants")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH_SIZE),
      BATCH_SIZE,
    ),
  invites: async (ctx, userId) => {
    const [made, targeting] = await Promise.all([
      ctx.db
        .query("invites")
        .withIndex("by_invited_by", (q) => q.eq("invitedBy", userId))
        .take(BATCH_SIZE),
      ctx.db
        .query("invites")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH_SIZE),
    ]);

    return purgeDualRows(ctx.db, made, targeting);
  },
  resetLinks: async (ctx, userId) => {
    const [made, targeting] = await Promise.all([
      ctx.db
        .query("resetLinks")
        .withIndex("by_made_by", (q) => q.eq("madeBy", userId))
        .take(BATCH_SIZE),
      ctx.db
        .query("resetLinks")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH_SIZE),
    ]);

    return purgeDualRows(ctx.db, made, targeting);
  },
  tileApprovals: async (ctx, userId) =>
    purgeRows(
      ctx.db,
      await ctx.db
        .query("tileApprovals")
        .withIndex("by_user_intent_state_expiration", (q) => q.eq("userId", userId))
        .take(BATCH_SIZE),
      BATCH_SIZE,
    ),
  unlockStrikes: async (ctx, userId) =>
    purgeRows(
      ctx.db,
      await ctx.db
        .query("unlockStrikes")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH_SIZE),
      BATCH_SIZE,
    ),
  deviceSettings: async (ctx, userId) =>
    purgeRows(
      ctx.db,
      await ctx.db
        .query("deviceSettings")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(BATCH_SIZE),
      BATCH_SIZE,
    ),
  downloads: purgeDownloadsStage,
  shareLinks: purgeShareLinksStage,
  grants: purgeGrantsStage,
  movies: purgeUserMoviesBatch,
  music: purgeUserMusicBatch,
  photos: async (ctx, userId) => ({ cleaned: 0, ...(await purgeUserPhotosBatch(ctx, userId)) }),
};

/** Executes one bounded, retry-safe cleanup batch for a deleted account and schedules the next. */
export const step = internalMutation({
  args: { deletionId: v.id("accountDeletions") },
  returns: v.null(),
  handler: async (ctx, { deletionId }) => {
    const run = await ctx.db.get(deletionId);

    if (run === null || run.stage === "done") return null;

    const result = await stageRunners[run.stage](ctx, run.userId);
    const now = Date.now();
    const cleaned = run.cleaned + result.cleaned;
    const stage = result.done ? nextStage(run.stage) : run.stage;

    if (stage === "done") {
      await ctx.db.patch(run._id, {
        stage,
        cleaned,
        updatedAt: now,
        completedAt: now,
        scheduledId: undefined,
      });

      return null;
    }

    const scheduledId = await ctx.scheduler.runAfter(0, internal.core.accounts.deletion.step, {
      deletionId,
    });

    await ctx.db.patch(run._id, { stage, cleaned, updatedAt: now, scheduledId });

    return null;
  },
});

/**
 * Resumes any stalled unfinished account deletion runs (for example, after a backup restore or
 * crash) and sweeps completed deletion tombstones past their retention window.
 */
export const recoverAndSweepDeletions = async (ctx: CleanupCtx, now: number): Promise<boolean> => {
  const stalled = await ctx.db
    .query("accountDeletions")
    .withIndex("by_completed", (q) =>
      q.eq("completedAt", undefined).lt("updatedAt", now - STALLED_AFTER_MS),
    )
    .take(10);

  const recoveredFlags = await Promise.all(
    stalled.map(async (run) => {
      if (run.scheduledId !== undefined) {
        const pending = await ctx.db.system.get(run.scheduledId);

        if (pending?.state.kind === "pending" || pending?.state.kind === "inProgress") return false;
      }

      const scheduledId = await ctx.scheduler.runAfter(0, internal.core.accounts.deletion.step, {
        deletionId: run._id,
      });

      await ctx.db.patch(run._id, { updatedAt: now, scheduledId });

      return true;
    }),
  );

  const recovered = recoveredFlags.filter(Boolean).length;

  const expired = await ctx.db
    .query("accountDeletions")
    .withIndex("by_completed", (q) =>
      q.gt("completedAt", 0).lt("completedAt", now - COMPLETED_RETENTION_MS),
    )
    .take(BATCH_SIZE);

  await Promise.all(expired.map((run) => ctx.db.delete(run._id)));

  return (recovered > 0 && stalled.length === 10) || expired.length === BATCH_SIZE;
};

/** Hourly cron mutation for stalled account deletion recovery and completed-record expiry. */
export const recoverAndSweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if (await recoverAndSweepDeletions(ctx, Date.now())) {
      await ctx.scheduler.runAfter(0, internal.core.accounts.deletion.recoverAndSweep, {});
    }

    return null;
  },
});
