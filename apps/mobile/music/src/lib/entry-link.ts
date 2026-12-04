/**
 * Invite and password reset links. The account client's links are `<server>/invite#<code>` and
 * `<server>/reset#<code>`, the code in the fragment so no request carries it (ADR 0020); the
 * app's own deep links are `music://invite/<code>?server=<server>` and the same for `reset`. Path
 * links, `<server>/invite/<code>`, are refused as the account client refuses them. Parsed
 * with patterns rather than `URL`, whose query support React Native only partly implements.
 */
import { isFailure } from "@lar-media/mobile-core/failure";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { normalizeServerUrl } from "@lar-media/mobile-core/server";
import type { QueryState } from "@lar-media/sdk/react";

import type { InviteOffer } from "./models";
import { sameServer } from "./server";
import type { SettledPhase } from "./session-phase";

/** Which entry screen a link opens. */
type EntryKind = "invite" | "reset";

export interface EntryLink {
  readonly kind: EntryKind;
  readonly secret: string;
  /** The server as the link names it, possibly without a scheme; null for the connected one. */
  readonly server: string | null;
}

const SECRET = /^[\w.-]{1,200}$/u;

const APP_LINK =
  /^music:\/{2,3}(?<kind>invite|reset)\/(?<secret>[^/?#]+)\/?(?:\?(?<query>[^#]*))?(?:#.*)?$/iu;

const PATH_LINK = /^\/(?<kind>invite|reset)\/(?<secret>[^/?#]+)\/?(?:[?#].*)?$/iu;

const WEB_LINK =
  /^(?<base>(?:https?:\/\/)?[^/?#\s]+(?:\/[^?#\s]*?)?)\/(?<kind>invite|reset)\/?#(?<secret>[^#\s]+)$/iu;

const decode = (text: string): string | null => {
  try {
    return decodeURIComponent(text);
  } catch {
    return null;
  }
};

const serverParam = (query: string | undefined): string | null => {
  for (const pair of (query ?? "").split("&")) {
    const [key = "", ...rest] = pair.split("=");

    if (key === "server") return decode(rest.join("="));
  }

  return null;
};

const makeLink = (
  groups: Partial<Record<string, string>> | undefined,
  server: string | null,
): EntryLink | null => {
  const kind = groups?.["kind"]?.toLowerCase();
  const secret = decode(groups?.["secret"] ?? "");

  if ((kind !== "invite" && kind !== "reset") || secret === null || !SECRET.test(secret)) {
    return null;
  }

  return { kind, secret, server };
};

/** The entry link in opened or pasted text, or null when the text isn't one. */
export const parseEntryLink = (text: string): EntryLink | null => {
  const trimmed = text.trim();

  if (/^music:/iu.test(trimmed)) {
    const groups = APP_LINK.exec(trimmed)?.groups;

    return makeLink(groups, serverParam(groups?.["query"]));
  }

  if (trimmed.startsWith("/")) return makeLink(PATH_LINK.exec(trimmed)?.groups, null);

  const groups = WEB_LINK.exec(trimmed)?.groups;
  const base = groups?.["base"] ?? "";

  return normalizeServerUrl(base) === null ? null : makeLink(groups, base);
};

const SCREENS = {
  invite: "/invite/",
  reset: "/reset/",
} as const satisfies Record<EntryKind, string>;

/** The route the link opens; both open only while signed out. */
export const entryPath = (link: EntryLink): string =>
  `${SCREENS[link.kind]}${encodeURIComponent(link.secret)}`;

export const linkIsFor = (link: EntryLink, mediaUrl: string): boolean =>
  link.server === null || sameServer(link.server, mediaUrl);

/**
 * What a waiting link does on the screens of `phase`, null before the server first answers:
 *
 * - `open`: signed out, it opens its screen.
 * - `signedIn`: someone is signed in, so they are asked about an invite (`signedInChoice`), and
 *   told to sign out first for a reset link.
 * - `signingOut`: the person agreed to sign out for it (`switching`), which is under way.
 * - `drop`: a server with nobody on it yet, or none, has nothing for it to open.
 * - `wait`: the server has not said who is signed in: a saved answer stands in, the server is
 *   unreachable, or the downloads stand in. A saved answer is not the server's, so the link waits
 *   for it, however long, until the person forgets it or another link replaces it.
 * - `tell`: it has waited `LINK_WAIT_MS` without the server's answer, so the person is told, once,
 *   that the server isn't answering and the link opens once it does.
 */
export type EntryLinkStep = "open" | "signedIn" | "signingOut" | "drop" | "wait" | "tell";

export const entryLinkStep = <L>(
  phase: SettledPhase | null,
  wait: LinkWait<L>,
  switching: boolean,
): EntryLinkStep => {
  const unheard = wait.waitedOut && !wait.told ? "tell" : "wait";
  const signedIn = switching ? "signingOut" : "signedIn";

  if (phase === null) return unheard;

  if (phase.kind === "signedOut") return "open";

  if (phase.kind === "ready") return phase.saved ? unheard : signedIn;

  if (phase.kind === "needsLibrary" || phase.kind === "scanning") return signedIn;

  if (phase.kind === "needsOwner" || phase.kind === "disconnected") return "drop";

  // Unreachable, or offline on the downloads: the server has not answered.
  return unheard;
};

/**
 * What a signed-in person is asked about an invite, from its lookup:
 *
 * - `wait`: the server has not answered. A saved answer may name an invite used since, so it waits
 *   for the server's.
 * - `same`: a sign-in invite for the person signed in, who has nobody to switch to.
 * - `switch`: anyone else's invite. `to` is who a sign-in invite signs in, null for a join invite,
 *   which makes someone new.
 * - `ended`: the invite no longer works: `expired` when it ran out, was used, or was revoked, else
 *   the code was never an invite.
 * - `failed`: the lookup failed for another reason, such as the server not answering.
 */
export type SignedInChoice =
  | { readonly kind: "wait" }
  | { readonly kind: "same" }
  | { readonly kind: "switch"; readonly to: string | null }
  | { readonly kind: "ended"; readonly expired: boolean }
  | { readonly kind: "failed"; readonly cause: unknown };

/** What `username`, signed in, is asked about the invite `lookup` shows. */
export const signedInChoice = (
  username: string,
  lookup: QueryState<InviteOffer>,
): SignedInChoice => {
  if (lookup.status === "loading") return { kind: "wait" };

  if (lookup.status === "error") {
    if (isFailure(lookup.error, "Expired")) return { kind: "ended", expired: true };

    return isFailure(lookup.error, "NotFound") || isFailure(lookup.error, "InvalidArgs")
      ? { kind: "ended", expired: false }
      : { kind: "failed", cause: lookup.error };
  }

  if (lookup.saved === true) return { kind: "wait" };

  const offer = lookup.data;

  if (offer.kind === "join") return { kind: "switch", to: null };

  // Usernames are unique whatever their case (ADR 0003).
  return offer.username.toLowerCase() === username.toLowerCase()
    ? { kind: "same" }
    : { kind: "switch", to: offer.username };
};
