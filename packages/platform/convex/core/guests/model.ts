import { guestOrigin } from "@lar-media/contracts/guest-address";
import { v } from "convex/values";
import type { Infer } from "convex/values";

import { domainItem } from "../../../commands/access";
import { playableDomain } from "../../../commands/scopes";
import type { Doc, Id } from "../../_generated/dataModel";
import type { DatabaseReader, DatabaseWriter } from "../../_generated/server";
import { fail } from "../lib/errors";
import { printableWithin } from "../lib/names";

/** A share link is `mg_<linkId>.<secret>`; the secret is stored as SHA-256 and shown once. */
export const LINK_PREFIX = "mg";

/** Random bytes in a link's secret. */
export const LINK_SECRET_BYTES = 32;

/**
 * Where a share link opens under the guest address. The code rides in the fragment, which no
 * browser sends, so no request line, proxy, or server log ever holds it.
 */
export const LINK_PATH = "/guest#";

/** How long a link lasts when its maker does not say. */
export const DEFAULT_DAYS = 7;

/** The longest a link can last. */
export const DAYS_MAX = 30;

/** Guests one link can ever let in, so a leaked link makes at most this many. */
export const GUESTS_PER_LINK_MAX = 50;

/** Guests one link lets in per hour. */
export const OPENS_PER_LINK_PER_HOUR = 30;

/** Links one person makes per hour. */
export const LINKS_PER_HOUR = 30;

/** The longest display name a guest may give, in code points. */
export const NAME_MAX = 32;

/**
 * What a link names, as stored. A group session is the one its maker hosted when they made the
 * link, by id, so the link never follows them into another session.
 */
export const storedTarget = v.union(
  v.object({ kind: v.literal("item"), item: domainItem }),
  v.object({
    kind: v.literal("session"),
    sessionId: v.id("togetherSessions"),
    domain: playableDomain,
  }),
);

/** What a link names, as stored. */
export type StoredTarget = Infer<typeof storedTarget>;

/**
 * What a maker asks a link for, and what its maker and its guests are shown: an item, or the group
 * session its maker hosts in a domain. The same shape as `shareTarget` in the command list.
 */
export const shareTarget = v.union(
  v.object({ kind: v.literal("item"), item: domainItem }),
  v.object({ kind: v.literal("session"), domain: playableDomain }),
);

/** What a maker asks a link for. */
export type ShareTarget = Infer<typeof shareTarget>;

/** A stored target as its maker and its guests are shown it: a session by its domain alone. */
export const shownTarget = (target: StoredTarget): ShareTarget =>
  target.kind === "item" ? target : { kind: "session", domain: target.domain };

/**
 * One share link (ADR 0007). After it is made only a revoke writes it, so a guest's live check,
 * which reads it on every call, reruns on nothing else.
 */
export const linkDocument = v.object({
  /** SHA-256 of the secret half of the code, hex. */
  secretHash: v.string(),
  maker: v.id("users"),
  /**
   * The maker's `sessionGeneration` when they made it. Losing the right to make links ends the
   * maker's sessions, so the link stays dead even if the right comes back (ADR 0005).
   */
  makerGeneration: v.number(),
  /** The switch's `epoch` when it was made; turning guest links off ends it for good. */
  switchEpoch: v.number(),
  target: storedTarget,
  expiresAt: v.number(),
  revokedAt: v.union(v.number(), v.null()),
});

/** A share link's row. */
export type LinkDoc = Doc<"shareLinks">;

/**
 * What the guest address serves, at most one row: the admin-wide switch for guest links, the
 * address itself, and the admin's setting for agents from the internet. No row reads as all off.
 * Turning guest links off bumps `epoch`, so turning them on again revives no link, and turning
 * agents off bumps `agentsEpoch`, so turning them on again revives no key's switch.
 */
export const guestAccessDocument = v.object({
  enabled: v.boolean(),
  epoch: v.number(),
  /**
   * The install's `LAR_GUEST_URL`, an origin such as `https://media.tail1234.ts.net`, which
   * every start writes here (`access.ts`); null when the install has none.
   */
  address: v.union(v.string(), v.null()),
  /**
   * The admin's setting for agents from the internet: `true` while the guest address serves
   * `/mcp` to API keys whose own switch is on (ADR 0030), absent while it does not.
   */
  agents: v.optional(v.literal(true)),
  /** Moves on each time the agents setting goes off; absent reads as 0. */
  agentsEpoch: v.optional(v.number()),
});

/** The switches and the guest address as they stand. */
export interface GuestAccess {
  readonly enabled: boolean;
  readonly epoch: number;
  readonly address: string | null;
  /** Whether the admin lets agents reach `/mcp` from the internet. */
  readonly agents: boolean;
  /** The agents setting's epoch: a key's switch holds only within the epoch it was set in. */
  readonly agentsEpoch: number;
}

const OFF: GuestAccess = { enabled: false, epoch: 0, address: null, agents: false, agentsEpoch: 0 };

/** The switches and the address a switch row holds, or all off for none. */
const accessOf = (row: Doc<"guestAccess"> | null): GuestAccess =>
  row === null
    ? OFF
    : {
        enabled: row.enabled,
        epoch: row.epoch,
        address: row.address,
        agents: row.agents === true,
        agentsEpoch: row.agentsEpoch ?? 0,
      };

/** The switch row, or all off when there is none. */
export const guestAccessOf = async (db: DatabaseReader): Promise<GuestAccess> =>
  accessOf(await db.query("guestAccess").first());

/**
 * Whether the guest address serves `/mcp` now: the admin's setting is on and the install has a
 * guest address. A key also needs its own switch (`switchHolds`).
 */
export const agentsFromInternet = (access: GuestAccess): boolean =>
  access.agents && access.address !== null;

/**
 * Whether `key`'s internet switch is on: its owner switched it on while the agents setting was on,
 * and the setting has not gone off since. Turning the setting off ends every switch set before.
 */
export const switchHolds = (
  access: GuestAccess,
  key: Pick<Doc<"apiKeys">, "internetEpoch">,
): boolean => access.agents && key.internetEpoch === access.agentsEpoch;

/**
 * Whether `key` may sign in and be used at the guest door now: its switch holds (`switchHolds`)
 * and the guest address serves `/mcp` (`agentsFromInternet`).
 */
export const usableFromInternet = async (
  db: DatabaseReader,
  key: Pick<Doc<"apiKeys">, "internetEpoch">,
): Promise<boolean> => {
  const access = await guestAccessOf(db);

  return agentsFromInternet(access) && switchHolds(access, key);
};

/**
 * `access` with agents from the internet off. The epoch moves on when they were on, which ends
 * every key's switch, so turning them on again starts with none.
 */
export const agentsSwitchedOff = (access: GuestAccess): GuestAccess =>
  access.agents ? { ...access, agents: false, agentsEpoch: access.agentsEpoch + 1 } : access;

/**
 * `access` with guest links off. The epoch moves on when they were on, which ends every link made
 * since, so turning them on again revives none.
 */
export const switchedOff = (access: GuestAccess): GuestAccess =>
  access.enabled ? { ...access, enabled: false, epoch: access.epoch + 1 } : access;

/** Applies `change` to the switch row as it stands, writing only when something changed. */
export const changeGuestAccess = async (
  db: DatabaseWriter,
  change: (access: GuestAccess) => GuestAccess,
): Promise<void> => {
  const row = await db.query("guestAccess").first();
  const current = accessOf(row);
  const next = change(current);

  if (
    next.enabled === current.enabled &&
    next.epoch === current.epoch &&
    next.address === current.address &&
    next.agents === current.agents &&
    next.agentsEpoch === current.agentsEpoch
  ) {
    return;
  }

  const fields = {
    enabled: next.enabled,
    epoch: next.epoch,
    address: next.address,
    agentsEpoch: next.agentsEpoch,
  };

  if (row === null)
    await db.insert("guestAccess", next.agents ? { ...fields, agents: true } : fields);
  else await db.patch(row._id, { ...fields, agents: next.agents ? true : undefined });
};

/** Whether guest links are on and `link` was made since they last were. */
export const switchedOnFor = (access: GuestAccess, link: LinkDoc): boolean =>
  access.enabled && access.epoch === link.switchEpoch;

/** A guest's usernameKey: outside the username grammar, so no sign-in lookup ever finds it. */
export const guestKeyOf = (linkId: Id<"shareLinks">, guestNumber: number): string =>
  `~${linkId}.${guestNumber}`;

/** Below every guest's usernameKey and above every household one. */
export const GUEST_KEYS_FROM = "~";

export const requireGuestName = (typed: string): string =>
  printableWithin(typed, NAME_MAX) ??
  fail("invalid_args", `Give a name of 1 to ${NAME_MAX} printable characters`);

/** A guest address as an http or https origin, with no path, query, fragment, or credentials. */
export const requireGuestAddress = (typed: string): string =>
  guestOrigin(typed) ??
  fail("invalid_args", "Give the guest address as an origin, such as https://media.example.net");
