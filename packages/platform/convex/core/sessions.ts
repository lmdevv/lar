import type { PaginationResult } from "convex/server";
import { v } from "convex/values";

import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { DatabaseReader, MutationCtx } from "../_generated/server";
import type { LinkDoc } from "./guests/model";
import { linkHolds } from "./guests/standing";
import { paginate } from "./lib/paginate";
import { isSuspended } from "./permissions/policy";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a session lasts, and how long an unused refresh token keeps it alive. */
export const SESSION_MS = 30 * DAY_MS;

/** How long a JWT lasts. */
export const JWT_MS = 10 * 60 * 1000;

const TILE_SESSION_MS = 12 * 60 * 60 * 1000;

const PURGE_BATCH = 100;

/**
 * Refresh tokens one call deletes. A session gathers one per JWT lifetime, thousands over its life,
 * and each delete counts toward the 4,096 reads a call may make (a call deleting 4,820 failed at
 * the 4,077th), so the rest go a call at a time.
 */
const REFRESH_TOKENS_PER_CALL = 256;

const KEY_SESSIONS_MAX = 100;

/**
 * Sessions one device grant keeps: the one that issued it and each app's own. An app's later
 * exchange replaces its earlier one on its device, so a phone stays far below this, and revoking
 * the grant ends them all in one call. `trimGrantSessions` holds the family to it.
 */
export const GRANT_SESSIONS_MAX = 16;

type Session = Doc<"authSessions">;

/** How a session signed in. */
export type SessionKind = Session["kind"];

/** A session a provider opened, which Convex Auth mints tokens for. */
export interface SignedIn {
  readonly userId: Id<"users">;
  readonly sessionId: Id<"authSessions">;
}

export const signedIn = v.object({ userId: v.id("users"), sessionId: v.id("authSessions") });

/** What opens a session. */
export type Opening =
  | { readonly kind: "password" }
  | { readonly kind: "apiKey"; readonly key: Doc<"apiKeys"> }
  | {
      readonly kind: "deviceCode";
      readonly code: Extract<Doc<"deviceCodes">, { readonly state: "approved" }>;
    }
  | { readonly kind: "tile"; readonly device: Doc<"devices">; readonly joined: number }
  | { readonly kind: "guest"; readonly link: LinkDoc }
  | { readonly kind: "grant"; readonly grant: Doc<"deviceGrants"> };

const currentGeneration = (kind: SessionKind, user: Doc<"users">): number =>
  kind === "apiKey" ? user.keyGeneration : user.sessionGeneration;

const isLive = (session: Session, user: Doc<"users">, now: number): boolean =>
  !isSuspended(user) &&
  session.userId === user._id &&
  session.expirationTime > now &&
  session.generation === currentGeneration(session.kind, user);

type BoundDevice = NonNullable<Extract<Session, { readonly kind: "tile" }>["device"]>;

/** The device a session is bound to; an API key is bound to none. */
export const boundDevice = (session: Session): BoundDevice | null =>
  session.kind === "apiKey" || session.kind === "guest" ? null : (session.device ?? null);

/**
 * Whether the device a session is bound to still carries it (ADR 0006): the device exists at the
 * generation the session was bound at, and a tile also fills the device's slot and belongs to
 * someone the shared devices list. So a mode change, a removal, a new tile, and an opt-out end
 * sessions without deleting them.
 */
const stillOnDevice = (
  session: Session,
  bound: BoundDevice,
  device: Doc<"devices"> | null,
  user: Doc<"users">,
): boolean => {
  if (device === null || device.generation !== bound.generation) return false;

  if (session.kind !== "tile") return true;

  return (
    device.mode === "shared" &&
    device.tile?.sessionId === session._id &&
    user.kind === "person" &&
    user.sharedDevices === true
  );
};

/** Whether a session bound to `device`, read with its user, is live. */
export const liveOnDevice = (
  session: Session,
  user: Doc<"users">,
  device: Doc<"devices">,
  now: number,
): boolean => {
  const bound = boundDevice(session);

  return (
    bound?.id === device._id &&
    isLive(session, user, now) &&
    stillOnDevice(session, bound, device, user)
  );
};

/** Whether a session of a household person is live, from its user and its device, both read. */
export const liveWithDevice = (
  session: Session,
  user: Doc<"users">,
  device: Doc<"devices"> | null,
  now: number,
): boolean => {
  const guest = session.kind === "guest" || (user.kind === "person" && user.role === "guest");

  if (guest || !isLive(session, user, now)) return false;

  const bound = boundDevice(session);

  return bound === null || stillOnDevice(session, bound, device, user);
};

const fitsUser = async (
  db: DatabaseReader,
  session: Session,
  user: Doc<"users">,
  now: number,
): Promise<boolean> => {
  if (user.kind !== "person" || user.role !== "guest") return session.kind !== "guest";

  if (session.kind !== "guest") return false;

  return linkHolds(db, user, now);
};

/** A session that is live, and its user. */
export interface LiveSession {
  readonly session: Session;
  readonly user: Doc<"users">;
}

/** A session and its user when the session is live, or null. */
export const liveSession = async (
  db: DatabaseReader,
  sessionId: Id<"authSessions">,
  now: number,
): Promise<LiveSession | null> => {
  const session = await db.get(sessionId);
  const user = session === null ? null : await db.get(session.userId);

  if (session === null || user === null || !isLive(session, user, now)) return null;

  if (!(await fitsUser(db, session, user, now))) return null;

  const bound = boundDevice(session);

  if (bound === null) return { session, user };

  return stillOnDevice(session, bound, await db.get(bound.id), user) ? { session, user } : null;
};

/** Whether a key still signs in: not suspended, not ended by a key cut, and not expired. */
export const keyWorks = (key: Doc<"apiKeys">, user: Doc<"users">, now: number): boolean =>
  !isSuspended(user) &&
  key.generation === user.keyGeneration &&
  (key.expiresAt === undefined || key.expiresAt > now);

const keySessions = (db: DatabaseReader, keyId: Id<"apiKeys">) =>
  db.query("authSessions").withIndex("by_key", (q) => q.eq("keyId", keyId));

const endKeySessionsBeyondNewest = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  keyId: Id<"apiKeys">,
): Promise<void> => {
  const newest = await keySessions(ctx.db, keyId)
    .order("desc")
    .take(KEY_SESSIONS_MAX + 1);

  await Promise.all(newest.slice(KEY_SESSIONS_MAX).map((oldest) => endSession(ctx, oldest._id)));
};

/** The sessions a device grant issued or minted, newest first. */
export const grantSessions = (db: DatabaseReader, grantId: Id<"deviceGrants">) =>
  db
    .query("authSessions")
    .withIndex("by_grant", (q) => q.eq("grant", grantId))
    .order("desc");

/**
 * Keeps a grant's family at `GRANT_SESSIONS_MAX` sessions, sparing `keep`, the session just added.
 * It ends sessions on no device first, oldest first: an app that exchanged and never enrolled, as
 * after a crash or a reinstall, left them. So an app that keeps exchanging signs no other app on the
 * phone out, and only a family of enrolled apps loses its oldest one.
 */
export const trimGrantSessions = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  grantId: Id<"deviceGrants">,
  keep: Id<"authSessions">,
): Promise<void> => {
  const family = await grantSessions(ctx.db, grantId).take(GRANT_SESSIONS_MAX + 1);
  const extra = family.length - GRANT_SESSIONS_MAX;

  if (extra <= 0) return;

  const oldestFirst = family.filter((session) => session._id !== keep).toReversed();

  const ended = [
    ...oldestFirst.filter((session) => boundDevice(session) === null),
    ...oldestFirst.filter((session) => boundDevice(session) !== null),
  ].slice(0, extra);

  await Promise.all(ended.map((session) => endSession(ctx, session._id)));
};

/**
 * Ends every session a grant issued or minted, at once. They are at most `GRANT_SESSIONS_MAX`
 * rows, and their refresh tokens are left to expire and be swept, as a key's are.
 */
export const endGrantSessions = async (
  ctx: Pick<MutationCtx, "db">,
  grantId: Id<"deviceGrants">,
): Promise<void> => {
  const sessions = await grantSessions(ctx.db, grantId).collect();

  await Promise.all(sessions.map((session) => ctx.db.delete(session._id)));
};

/** Opens a session for `user`, stamped with the generation of what opened it. */
export const openSession = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  user: Doc<"users">,
  opening: Opening,
  now: number,
): Promise<Id<"authSessions">> => {
  const fields = { userId: user._id, expirationTime: now + SESSION_MS };

  if (opening.kind === "password") {
    return ctx.db.insert("authSessions", {
      ...fields,
      kind: "password",
      generation: user.sessionGeneration,
    });
  }

  if (opening.kind === "apiKey") {
    const accessCap = "kind" in opening.key ? opening.key.accessTokenExpiresAt : Infinity;

    const sessionId = await ctx.db.insert("authSessions", {
      ...fields,
      kind: "apiKey",
      expirationTime: Math.min(fields.expirationTime, opening.key.expiresAt ?? Infinity, accessCap),
      generation: opening.key.generation,
      keyId: opening.key._id,
      scopes: opening.key.scopes,
    });

    await endKeySessionsBeyondNewest(ctx, opening.key._id);

    return sessionId;
  }

  if (opening.kind === "guest") {
    const expirationTime = Math.min(fields.expirationTime, opening.link.expiresAt);

    const sessionId = await ctx.db.insert("authSessions", {
      ...fields,
      kind: "guest",
      expirationTime,
      generation: user.sessionGeneration,
    });

    await ctx.scheduler.runAt(expirationTime, internal.core.sessions.expireGuest, { sessionId });

    return sessionId;
  }

  if (opening.kind === "grant") {
    const sessionId = await ctx.db.insert("authSessions", {
      ...fields,
      kind: "grant",
      generation: user.sessionGeneration,
      grant: opening.grant._id,
    });

    await trimGrantSessions(ctx, opening.grant._id, sessionId);

    return sessionId;
  }

  if (opening.kind === "tile") {
    return ctx.db.insert("authSessions", {
      ...fields,
      kind: "tile",
      expirationTime: now + TILE_SESSION_MS,
      generation: user.sessionGeneration,
      device: {
        id: opening.device._id,
        generation: opening.device.generation,
        joined: opening.joined,
      },
    });
  }

  return ctx.db.insert("authSessions", {
    ...fields,
    kind: "deviceCode",
    generation: opening.code.generation,
    scopes: opening.code.scopes,
    clientName: opening.code.clientName,
  });
};

const schedulePurge = async (
  ctx: Pick<MutationCtx, "scheduler">,
  userId: Id<"users">,
  table: "authSessions" | "apiKeys",
): Promise<void> => {
  await ctx.scheduler.runAfter(0, internal.core.sessions.purge, { userId, table, cursor: null });
};

const deleteRefreshTokens = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  sessionId: Id<"authSessions">,
): Promise<void> => {
  const batch = await ctx.db
    .query("authRefreshTokens")
    .withIndex("sessionId", (q) => q.eq("sessionId", sessionId))
    .take(REFRESH_TOKENS_PER_CALL + 1);

  await Promise.all(
    batch.slice(0, REFRESH_TOKENS_PER_CALL).map((token) => ctx.db.delete(token._id)),
  );

  if (batch.length > REFRESH_TOKENS_PER_CALL) {
    await ctx.scheduler.runAfter(0, internal.core.sessions.endRefreshTokens, { sessionId });
  }
};

/**
 * Ends one session at once, and deletes its refresh tokens a batch per call. A session already
 * gone is left alone: whatever deleted it deletes its tokens, or leaves them to the sweep, so a
 * repeated end never starts a second chain of deletions.
 */
export const endSession = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  sessionId: Id<"authSessions">,
): Promise<void> => {
  if ((await ctx.db.get(sessionId)) === null) return;

  await ctx.db.delete(sessionId);
  await deleteRefreshTokens(ctx, sessionId);
};

/** Ends a guest on the server's clock, invalidating live reads even while audio is buffered. */
export const expireGuest = internalMutation({
  args: { sessionId: v.id("authSessions") },
  returns: v.null(),
  handler: async (ctx, { sessionId }) => {
    const session = await ctx.db.get(sessionId);

    if (session?.kind === "guest" && session.expirationTime <= Date.now()) {
      await endSession(ctx, sessionId);
    }

    return null;
  },
});

/** The refresh tokens an ended session still has, past the batch `endSession` deleted. */
export const endRefreshTokens = internalMutation({
  args: { sessionId: v.id("authSessions") },
  returns: v.null(),
  handler: async (ctx, { sessionId }) => {
    await deleteRefreshTokens(ctx, sessionId);

    return null;
  },
});

/**
 * Ends every session a key opened, at once. They are at most `KEY_SESSIONS_MAX` rows, and their
 * refresh tokens are left to expire and be swept, so the call stays inside Convex's write limit.
 */
export const endKeySessions = async (
  ctx: Pick<MutationCtx, "db">,
  keyId: Id<"apiKeys">,
): Promise<void> => {
  const sessions = await keySessions(ctx.db, keyId).collect();

  await Promise.all(sessions.map((session) => ctx.db.delete(session._id)));
};

/** Deletes up to `limit` sessions that expired before `now`, and says how many it deleted. */
export const sweepExpiredSessions = async (
  ctx: Pick<MutationCtx, "db">,
  now: number,
  limit: number,
): Promise<number> => {
  const expired = await ctx.db
    .query("authSessions")
    .withIndex("by_expiration", (q) => q.lt("expirationTime", now))
    .take(limit);

  await Promise.all(expired.map((session) => ctx.db.delete(session._id)));

  return expired.length;
};

/** Ends every password and device session of the user except `keep`. */
export const endUserSessions = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  user: Doc<"users">,
  keep?: Id<"authSessions">,
): Promise<void> => {
  const generation = user.sessionGeneration + 1;

  await ctx.db.patch(user._id, { sessionGeneration: generation });

  const kept = keep === undefined ? null : await ctx.db.get(keep);

  if (kept !== null && kept.userId === user._id && kept.kind !== "apiKey") {
    await ctx.db.patch(kept._id, { generation });
  }

  await schedulePurge(ctx, user._id, "authSessions");
};

/** Ends every session and API key of the user. */
export const endUserCredentials = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  user: Doc<"users">,
): Promise<void> => {
  await ctx.db.patch(user._id, {
    sessionGeneration: user.sessionGeneration + 1,
    keyGeneration: user.keyGeneration + 1,
  });
  await schedulePurge(ctx, user._id, "apiKeys");
  await schedulePurge(ctx, user._id, "authSessions");
};

/** Ends every API key of the user and the sessions they opened. */
export const endUserKeys = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  user: Doc<"users">,
): Promise<void> => {
  await ctx.db.patch(user._id, { keyGeneration: user.keyGeneration + 1 });
  await schedulePurge(ctx, user._id, "apiKeys");
  await schedulePurge(ctx, user._id, "authSessions");
};

const deleteEnded = async <Row extends Doc<"authSessions"> | Doc<"apiKeys">>(
  page: PaginationResult<Row>,
  ended: (row: Row) => boolean,
  drop: (row: Row) => Promise<void>,
): Promise<PaginationResult<Row>> => {
  await Promise.all(page.page.flatMap((row) => (ended(row) ? [drop(row)] : [])));

  return page;
};

/**
 * Deletes an ended session and schedules its refresh tokens' deletion, a batch per call, so a page
 * of sessions stays inside one call's reads however many tokens each gathered.
 */
export const dropSession = async (
  ctx: Pick<MutationCtx, "db" | "scheduler">,
  sessionId: Id<"authSessions">,
): Promise<void> => {
  await ctx.db.delete(sessionId);
  await ctx.scheduler.runAfter(0, internal.core.sessions.endRefreshTokens, { sessionId });
};

const purgeArgs = {
  userId: v.id("users"),
  table: v.union(v.literal("authSessions"), v.literal("apiKeys")),
  cursor: v.union(v.string(), v.null()),
};

/** Deletes a user's ended sessions or keys a page at a time, and schedules the next page. */
export const purge = internalMutation({
  args: purgeArgs,
  returns: v.null(),
  handler: async (ctx, { userId, table, cursor }) => {
    const user = await ctx.db.get(userId);

    if (user === null) return null;
    const now = Date.now();
    const options = { numItems: PURGE_BATCH, cursor };

    const page =
      table === "authSessions"
        ? await deleteEnded(
            await paginate(
              ctx.db,
              { table, index: "userId", range: (q) => q.eq("userId", userId) },
              options,
            ),
            (session) => !isLive(session, user, now),
            (session) => dropSession(ctx, session._id),
          )
        : await deleteEnded(
            await paginate(
              ctx.db,
              { table, index: "by_user", range: (q) => q.eq("userId", userId) },
              options,
            ),
            (key) => !keyWorks(key, user, now),
            (key) => ctx.db.delete(key._id),
          );

    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.core.sessions.purge, {
        userId,
        table,
        cursor: page.continueCursor,
      });
    }

    return null;
  },
});
