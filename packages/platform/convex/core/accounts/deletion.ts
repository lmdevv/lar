import { v } from "convex/values";

import type { ContentDomain } from "../../../commands/scopes";
import { internal } from "../../_generated/api";
import type { Doc, Id } from "../../_generated/dataModel";
import { internalMutation } from "../../_generated/server";
import type { DatabaseReader, MutationCtx } from "../../_generated/server";
import { purgeUserMoviesBatch, removeOwnedVideoPlaylist } from "../../movies/accountCleanup";
import {
  purgeUserMusicBatch,
  removeOwnedPlaylist,
  removeOwnedStation,
  transferOwnedPlaylist,
  transferOwnedStation,
} from "../../music/accountCleanup";
import { deleteKey } from "../auth/apiKeys";
import { releaseTile } from "../devices/facts";
import { purgeUserDownloadsBatch } from "../downloads";
import { inOrder } from "../lib/inOrder";
import { signInLimit } from "../lib/passwords";
import { GROUPS_PER_USER_MAX, grantsOn } from "../permissions/grants";
import { isSuspended } from "../permissions/policy";
import type { PersonDoc } from "../permissions/policy";
import { dropSession, endGrantSessions } from "../sessions";
import { memberIn } from "../together/access";
import { dropMember } from "../together/members";
import { endSession as endTogetherSession } from "../together/sessions";
import { accountDeletionStages } from "./model";
import type { AccountDeletionStage } from "./model";

const CONTENT_DOMAINS: ReadonlyArray<ContentDomain> = ["movies", "music"];

const BATCH_SIZE = 100;

const GRANTS_BATCH = 20;

const LOOKUP_CHUNK = 16;

const GUESTS_PER_CALL = 10;

const SHARED_DEVICES_SCAN = 200;

const STALLED_AFTER_MS = 5 * 60 * 1000;

const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

type CleanupCtx = Pick<MutationCtx, "db" | "scheduler">;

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
  domain: ContentDomain,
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

/**
 * Ends any live group sessions hosted by `userId`, drops their group-session memberships, and
 * clears any shared-device tile they hold. Runs atomically on both suspension and deletion.
 */
export const evictLivePresence = async (ctx: CleanupCtx, userId: Id<"users">): Promise<number> => {
  const domainCounts = await Promise.all(
    CONTENT_DOMAINS.map((domain) => evictDomainPresence(ctx, userId, domain)),
  );

  const sharedDevices = await ctx.db
    .query("devices")
    .withIndex("by_mode", (q) => q.eq("mode", "shared"))
    .take(SHARED_DEVICES_SCAN);

  const heldDevices = sharedDevices.filter(
    (device): device is Extract<Doc<"devices">, { readonly mode: "shared" }> =>
      device.mode === "shared" && device.tile?.userId === userId,
  );

  await Promise.all(heldDevices.map((device) => releaseTile(ctx, device)));

  return domainCounts.reduce((sum, count) => sum + count, 0) + heldDevices.length;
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

interface StageResult {
  readonly cleaned: number;
  readonly done: boolean;
}

const purgeSessionsStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const rows = await ctx.db
    .query("authSessions")
    .withIndex("userId", (q) => q.eq("userId", userId))
    .take(BATCH_SIZE);

  await Promise.all(rows.map((row) => dropSession(ctx, row._id)));

  return { cleaned: rows.length, done: rows.length < BATCH_SIZE };
};

const purgeApiKeysStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const rows = await ctx.db
    .query("apiKeys")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .take(BATCH_SIZE);

  await Promise.all(rows.map((row) => deleteKey(ctx, row._id)));

  return { cleaned: rows.length, done: rows.length < BATCH_SIZE };
};

const purgeDeviceGrantsStage = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
): Promise<StageResult> => {
  const rows = await ctx.db
    .query("deviceGrants")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .take(BATCH_SIZE);

  await Promise.all(
    rows.map(async (row) => {
      await endGrantSessions(ctx, row._id);
      await ctx.db.delete(row._id);
    }),
  );

  return { cleaned: rows.length, done: rows.length < BATCH_SIZE };
};

const purgeInvitesStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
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

  const ids = [...new Set([...made, ...targeting].map((row) => row._id))];

  await Promise.all(ids.map((id) => ctx.db.delete(id)));

  return { cleaned: ids.length, done: made.length < BATCH_SIZE && targeting.length < BATCH_SIZE };
};

const purgeResetLinksStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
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

  const ids = [...new Set([...made, ...targeting].map((row) => row._id))];

  await Promise.all(ids.map((id) => ctx.db.delete(id)));

  return { cleaned: ids.length, done: made.length < BATCH_SIZE && targeting.length < BATCH_SIZE };
};

const purgeTileApprovalsStage = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
): Promise<StageResult> => {
  const rows = await ctx.db
    .query("tileApprovals")
    .withIndex("by_user_intent_state_expiration", (q) => q.eq("userId", userId))
    .take(BATCH_SIZE);

  await Promise.all(rows.map((row) => ctx.db.delete(row._id)));

  return { cleaned: rows.length, done: rows.length < BATCH_SIZE };
};

const purgeUnlockStrikesStage = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
): Promise<StageResult> => {
  const rows = await ctx.db
    .query("unlockStrikes")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .take(BATCH_SIZE);

  await Promise.all(rows.map((row) => ctx.db.delete(row._id)));

  return { cleaned: rows.length, done: rows.length < BATCH_SIZE };
};

const purgeDeviceSettingsStage = async (
  ctx: CleanupCtx,
  userId: Id<"users">,
): Promise<StageResult> => {
  const rows = await ctx.db
    .query("deviceSettings")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .take(BATCH_SIZE);

  await Promise.all(rows.map((row) => ctx.db.delete(row._id)));

  return { cleaned: rows.length, done: rows.length < BATCH_SIZE };
};

const purgeDownloadsStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const cleaned = await purgeUserDownloadsBatch(ctx, userId, BATCH_SIZE);

  return { cleaned, done: cleaned < BATCH_SIZE };
};

const deleteGuestAccount = async (ctx: CleanupCtx, guestId: Id<"users">): Promise<StageResult> => {
  const [sessions, settings, userSettings] = await Promise.all([
    ctx.db
      .query("authSessions")
      .withIndex("userId", (q) => q.eq("userId", guestId))
      .take(16),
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
    ...sessions.map((session) => dropSession(ctx, session._id)),
    ...settings.map((row) => ctx.db.delete(row._id)),
    ...userSettings.map((row) => ctx.db.delete(row._id)),
    ...CONTENT_DOMAINS.map(async (domain) => {
      const member = await memberIn(ctx.db, guestId, domain);

      if (member !== null) await dropMember(ctx, member);
    }),
  ]);

  const movies = await purgeUserMoviesBatch(ctx, guestId);
  const music = await purgeUserMusicBatch(ctx, guestId);

  const allCleared =
    sessions.length < 16 && settings.length < BATCH_SIZE && movies.done && music.done;

  const baseCleaned =
    sessions.length + settings.length + userSettings.length + movies.deleted + music.deleted;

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

interface ManagerSearch {
  found: Id<"users"> | null;
}

/**
 * Picks an active household person from `otherGrants` to inherit ownership of a shared resource:
 * scans in priority order (`manage`, `edit`, `view`) in bounded chunks and stops at the first
 * active match, falling back to a suspended grantee only if no active grantee exists, then the
 * server owner.
 */
const pickSharedSuccessor = async (
  db: DatabaseReader,
  otherGrants: ReadonlyArray<Doc<"grants">>,
  hasHousehold: boolean,
): Promise<Successor | null> => {
  const prioritized = [
    ...otherGrants.filter((row) => row.principal !== "household" && row.level === "manage"),
    ...otherGrants.filter((row) => row.principal !== "household" && row.level === "edit"),
    ...otherGrants.filter((row) => row.principal !== "household" && row.level === "view"),
  ];

  const found: SuccessorSearch = {
    active: null,
    suspended: null,
  };

  await inOrder(chunksOf(prioritized, LOOKUP_CHUNK), async (chunk) => {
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

const resolveManagedResource = (
  db: DatabaseReader,
  grant: Doc<"grants">,
): ManagedResource | null => {
  if (grant.resourceType === "library") {
    const id = db.normalizeId("libraries", grant.resourceId);

    return id === null ? null : { type: "library", id };
  }

  if (grant.resourceType === "playlist") {
    const id = db.normalizeId("playlists", grant.resourceId);

    return id === null ? null : { type: "playlist", id };
  }

  if (grant.resourceType === "videoPlaylist") {
    const id = db.normalizeId("videoPlaylists", grant.resourceId);

    return id === null ? null : { type: "videoPlaylist", id };
  }

  const id = db.normalizeId("radioStations", grant.resourceId);

  return id === null ? null : { type: "radioStation", id };
};

const grantsForManaged = (
  db: DatabaseReader,
  ref: ManagedResource,
): Promise<Array<Doc<"grants">>> => {
  if (ref.type === "library") return grantsOn(db, ref);

  if (ref.type === "playlist") return grantsOn(db, ref);

  if (ref.type === "videoPlaylist") return grantsOn(db, ref);

  return grantsOn(db, ref);
};

const findOtherManager = async (
  db: DatabaseReader,
  otherGrants: ReadonlyArray<Doc<"grants">>,
): Promise<Id<"users"> | null> => {
  const managerRows = otherGrants.filter(
    (row) => row.level === "manage" && row.principal !== "household",
  );

  const state: ManagerSearch = { found: null };

  await inOrder(chunksOf(managerRows, LOOKUP_CHUNK), async (chunk) => {
    if (state.found !== null) return;

    const users = await Promise.all(
      chunk.map(async (row) => {
        const otherId = db.normalizeId("users", row.principal);

        return otherId === null ? null : db.get(otherId);
      }),
    );

    const surviving = users.find(
      (user) =>
        user !== null && user.kind === "person" && user.role !== "guest" && !isSuspended(user),
    );

    if (surviving !== undefined && surviving !== null) state.found = surviving._id;
  });

  return state.found;
};

const purgeResourceGrantsBatch = async (
  ctx: CleanupCtx,
  grant: Doc<"grants">,
  otherGrants: ReadonlyArray<Doc<"grants">>,
  removeResource: () => Promise<void>,
): Promise<StageResult> => {
  if (otherGrants.length > BATCH_SIZE) {
    const batch = otherGrants.slice(0, BATCH_SIZE);

    await Promise.all(batch.map((row) => ctx.db.delete(row._id)));

    return { cleaned: batch.length, done: false };
  }

  await Promise.all([
    ...otherGrants.map((row) => ctx.db.delete(row._id)),
    ctx.db.delete(grant._id),
  ]);
  await removeResource();

  return { cleaned: otherGrants.length + 2, done: true };
};

const handleManagedGrant = async (ctx: CleanupCtx, grant: Doc<"grants">): Promise<StageResult> => {
  const ref = resolveManagedResource(ctx.db, grant);

  if (ref === null || (await ctx.db.get(ref.id)) === null) {
    await ctx.db.delete(grant._id);

    return { cleaned: 1, done: true };
  }

  const allGrants = await grantsForManaged(ctx.db, ref);
  const otherGrants = allGrants.filter((row) => row._id !== grant._id);
  const existingManagerId = await findOtherManager(ctx.db, otherGrants);

  if (existingManagerId !== null) {
    if (ref.type === "playlist") await transferOwnedPlaylist(ctx, ref.id, existingManagerId);
    else if (ref.type === "radioStation") {
      await transferOwnedStation(ctx, ref.id, existingManagerId);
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
    const station = await ctx.db.get(ref.id);

    if (hasHousehold && station !== null && station.previewUntil === null) {
      const ownerId = await ownerIdOf(ctx.db);

      if (ownerId !== null) {
        const ownerGrant = otherGrants.find((row) => row.principal === ownerId) ?? null;

        await ensureManageGrant(ctx.db, grant, ownerId, ownerGrant);
        await transferOwnedStation(ctx, ref.id, ownerId);
        await ctx.db.delete(grant._id);

        return { cleaned: 1, done: true };
      }
    }

    return purgeResourceGrantsBatch(ctx, grant, otherGrants, async () => {
      await removeOwnedStation(ctx, ref.id);
    });
  }

  const successor = await pickSharedSuccessor(ctx.db, otherGrants, hasHousehold);

  const sharedWithSomeoneElse =
    hasHousehold || (successor !== null && successor.existingGrant !== null);

  if (ref.type === "playlist") {
    if (sharedWithSomeoneElse && successor !== null) {
      await ensureManageGrant(ctx.db, grant, successor.userId, successor.existingGrant);
      await transferOwnedPlaylist(ctx, ref.id, successor.userId);
      await ctx.db.delete(grant._id);

      return { cleaned: 1, done: true };
    }

    return purgeResourceGrantsBatch(ctx, grant, otherGrants, async () => {
      await removeOwnedPlaylist(ctx, ref.id);
    });
  }

  if (sharedWithSomeoneElse && successor !== null) {
    await ensureManageGrant(ctx.db, grant, successor.userId, successor.existingGrant);
    await ctx.db.delete(grant._id);

    return { cleaned: 1, done: true };
  }

  return purgeResourceGrantsBatch(ctx, grant, otherGrants, async () => {
    await removeOwnedVideoPlaylist(ctx, ref.id);
  });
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
      cleaned: nonManage.length,
      done: nonManage.length === rows.length && rows.length < GRANTS_BATCH,
    };
  }

  const [firstManage] = rows;

  if (firstManage === undefined) return { cleaned: 0, done: true };

  const result = await handleManagedGrant(ctx, firstManage);

  return { cleaned: result.cleaned, done: result.done && rows.length === 1 };
};

const purgeMoviesStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const result = await purgeUserMoviesBatch(ctx, userId);

  return { cleaned: result.deleted, done: result.done };
};

const purgeMusicStage = async (ctx: CleanupCtx, userId: Id<"users">): Promise<StageResult> => {
  const result = await purgeUserMusicBatch(ctx, userId);

  return { cleaned: result.deleted, done: result.done };
};

type ActiveStage = Exclude<AccountDeletionStage, "done">;

const stageRunners: Readonly<
  Record<ActiveStage, (ctx: CleanupCtx, userId: Id<"users">) => Promise<StageResult>>
> = {
  authSessions: purgeSessionsStage,
  apiKeys: purgeApiKeysStage,
  deviceGrants: purgeDeviceGrantsStage,
  invites: purgeInvitesStage,
  resetLinks: purgeResetLinksStage,
  tileApprovals: purgeTileApprovalsStage,
  unlockStrikes: purgeUnlockStrikesStage,
  deviceSettings: purgeDeviceSettingsStage,
  downloads: purgeDownloadsStage,
  shareLinks: purgeShareLinksStage,
  grants: purgeGrantsStage,
  movies: purgeMoviesStage,
  music: purgeMusicStage,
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
