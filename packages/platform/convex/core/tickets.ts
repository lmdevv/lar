import { loadPhotoSeals } from "@lar-media/contracts/photo-seal";
import type { PhotoSeals } from "@lar-media/contracts/photo-seal";
import { loadPassKeys } from "@lar-media/contracts/sign-in";
import type { PassKeys } from "@lar-media/contracts/sign-in";
import {
  loadTicketKeyRing,
  PERSONAL_TICKET_MIN_MS,
  TICKET_KEYS_SETTING,
} from "@lar-media/contracts/ticket";
import type {
  ArtworkResource,
  IssuedTicket,
  TicketKeyRing,
  TicketKeysInvalid,
  TicketPurpose,
  TicketResource,
  TicketResult,
} from "@lar-media/contracts/ticket";
import { v } from "convex/values";

import type { MutationCtx } from "../_generated/server";
import type { Caller } from "./auth/caller";
import { fail } from "./lib/errors";
import { serverQuery } from "./lib/serverFacing";
import { liveSession } from "./sessions";

/**
 * What `load` makes of the ticket keys, made once per setting value, so a query that signs many
 * tickets or seals imports the keys once. A failure is not kept.
 */
const oncePerSetting = <Keys>(
  load: (text: string) => Promise<TicketResult<Keys, TicketKeysInvalid>>,
): (() => Promise<Keys>) => {
  const read = async (text: string): Promise<Keys> => {
    const loaded = await load(text);

    if (!loaded.ok) {
      throw new Error(
        `${TICKET_KEYS_SETTING} is not usable on this deployment: ${loaded.error.problem}`,
      );
    }

    return loaded.value;
  };

  let made: { readonly text: string; readonly keys: Promise<Keys> } | undefined;

  return () => {
    const text = process.env[TICKET_KEYS_SETTING] ?? "";

    if (made?.text !== text) {
      const keys = read(text);

      made = { text, keys };
      keys.catch(() => {
        if (made?.keys === keys) made = undefined;
      });
    }

    return made.keys;
  };
};

const keyRing: () => Promise<TicketKeyRing> = oncePerSetting(loadTicketKeyRing);

/**
 * The sign-in pass keys, which derive from the ticket keys (`@lar-media/contracts/sign-in`, ADR 0007).
 * The sign-in providers check passes with them (`core/auth/passes.ts`).
 */
export const passKeys: () => Promise<PassKeys> = oncePerSetting(loadPassKeys);

/**
 * The keys of photos' seals, which derive from the ticket keys too
 * (`@lar-media/contracts/photo-seal`, ADR 0032).
 */
export const photoSeals: () => Promise<PhotoSeals> = oncePerSetting(loadPhotoSeals);

interface PersonalTicketFor {
  /** The one playback the ticket starts, signed into it, such as `movies.play.start`'s id. */
  readonly playback?: string | undefined;
  readonly resource: TicketResource;
  readonly purpose: TicketPurpose;
  readonly lifetimeMs?: number | undefined;
  /**
   * Dates the ticket back to the last whole multiple of this many milliseconds, so every call in
   * that time answers the same text: for addresses a browser is to know again, since it keeps what
   * it loaded by its whole address. The ticket's lifetime counts from there.
   */
  readonly sameForMs?: number | undefined;
}

/**
 * Issues a ticket for the caller's own session, after the domain command's own access check. It
 * expires after `lifetimeMs`, at most 6 h, and never after the session does.
 *
 * Takes a mutation context so a query cannot call it: a subscription keeps a query's result until
 * the data it read changes, so it would hold an old personal ticket. Refuses `unauthenticated`
 * when the session is not live or ends too soon for a ticket, and `invalid_args` for a lifetime
 * under 1 s or not whole.
 */
export const issuePersonalTicket = async (
  ctx: Pick<MutationCtx, "db">,
  caller: Pick<Caller, "userId" | "sessionId">,
  request: PersonalTicketFor,
): Promise<IssuedTicket> => {
  const now = Date.now();
  const live = await liveSession(ctx.db, caller.sessionId, now);

  if (live === null || live.session.userId !== caller.userId) {
    return fail("unauthenticated", "This session has ended; sign in again");
  }

  const ring = await keyRing();

  const issued = await ring.issuePersonal({
    principal: { userId: caller.userId, sessionId: caller.sessionId },
    playback: request.playback,
    resource: request.resource,
    purpose: request.purpose,
    now: request.sameForMs === undefined ? now : now - (now % request.sameForMs),
    lifetimeMs: request.lifetimeMs,
    notAfter: live.session.expirationTime,
  });

  // One dated back can end before now, with a session that is about to.
  if (issued.ok && issued.value.expiresAt - now >= PERSONAL_TICKET_MIN_MS) return issued.value;

  return !issued.ok && issued.error.problem === "lifetime"
    ? fail("invalid_args", "A ticket lasts at least 1 second, in whole milliseconds")
    : fail("unauthenticated", "This session ends too soon for a ticket; sign in again");
};

/**
 * Issues a ticket for artwork that names no one. Every call in one 7-day bucket returns the same
 * string, valid one to two buckets, so a query may call it and image caches keep working.
 */
export const issueShareableTicket = async (resource: ArtworkResource): Promise<IssuedTicket> => {
  const ring = await keyRing();

  return ring.issueShareable({ resource, now: Date.now() });
};

/**
 * Whether the auth session a personal ticket names is still live, for the server to watch. It
 * reruns when the session or its user changes: sign-out, `endAll`, a key revoke. It does not
 * rerun as time passes, so the server ends the session itself at `endsAt`. A session that is not
 * the given user's, or is no session at all, is `ended`.
 */
export const sessionStatus = serverQuery({
  args: { userId: v.string(), sessionId: v.string() },
  returns: v.union(
    /** `guest`: a share link's guest holds it, so the server ranks its streams last (ADR 0014). */
    v.object({ state: v.literal("live"), endsAt: v.number(), guest: v.boolean() }),
    v.object({ state: v.literal("ended") }),
  ),
  handler: async (ctx, { userId, sessionId }) => {
    const id = ctx.db.normalizeId("authSessions", sessionId);
    const live = id === null ? null : await liveSession(ctx.db, id, Date.now());

    return live !== null && live.session.userId === userId
      ? {
          state: "live" as const,
          endsAt: live.session.expirationTime,
          guest: live.session.kind === "guest",
        }
      : { state: "ended" as const };
  },
});
