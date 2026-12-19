import type { Redacted } from "effect";
import { useState, useSyncExternalStore } from "react";

import { guestLinkActions } from "./guest-link-actions";
import { canQueryGuestLinks, guestExpiryDays, guestLinksAllowed } from "./guest-links";
import type { GuestLinkRow, GuestTarget } from "./guest-links";
import type { PlatformSdk } from "./platform/promise";
import { usePlatform, usePlatformQuery } from "./react";

export { titleGuestTarget } from "./guest-links";

export type { GuestLinkRow, GuestTarget } from "./guest-links";

/**
 * Loads the guest policy `useMayShareGuests` reads, for a route loader, once the session the
 * signed-in shell follows has answered and may hold account queries. The shell owns that session
 * query, and its failure screen, so this never asks for it. Never rejects.
 */
export const preloadGuestPolicy = async (platform: PlatformSdk): Promise<void> => {
  const me = platform.core.auth.sessions.current.watch().getSnapshot();

  if (canQueryGuestLinks(me.status === "success" ? me.data : undefined)) {
    await platform.core.guests.status.preload({});
  }
};

/** Reads guest policy only after this session proves it can hold account queries. */
export const useMayShareGuests = (): boolean => {
  const platform = usePlatform();
  const me = usePlatformQuery(platform.core.auth.sessions.current);

  const policy = usePlatformQuery(
    platform.core.guests.status,
    canQueryGuestLinks(me.status === "success" ? me.data : undefined) ? {} : "skip",
  );

  return guestLinksAllowed(policy.status === "success" ? policy.data : undefined);
};

/** The mounted dialog's fields, live rows, and actions. */
export interface GuestLinkForm {
  readonly expiry: string;
  readonly setExpiry: (value: string) => void;
  /** The one-time address, visible only while its live row is open. */
  readonly created: Redacted.Redacted | null;
  /** Create or revoke is awaiting the server. */
  readonly pending: boolean;
  /** A link was made in this dialog; keep Create disabled until it closes or revokes that link. */
  readonly made: boolean;
  readonly copied: boolean;
  /** Null when the expiry is not a whole number of days from 1 to 30. */
  readonly days: number | null;
  readonly create: () => Promise<void>;
  readonly revoke: (linkId: GuestLinkRow["linkId"]) => Promise<void>;
  readonly copy: () => Promise<void>;
}

/** Keeps a single creation in flight and owns its secret until the keyed form closes. */
export const useGuestLinkActions = (
  target: GuestTarget,
  rows: ReadonlyArray<GuestLinkRow>,
  clipboard: (text: string) => Promise<void>,
  notify: { readonly copied: () => void; readonly failed: (cause: unknown) => void },
): GuestLinkForm => {
  const links = usePlatform().core.guests.links;
  const [actions] = useState(() => guestLinkActions(target, links, clipboard, notify));
  const state = useSyncExternalStore(actions.subscribe, actions.getSnapshot, actions.getSnapshot);

  return {
    expiry: state.expiry,
    setExpiry: actions.setExpiry,
    created: actions.visible(rows),
    pending: state.pending,
    made: state.newLink !== null,
    copied: state.copied,
    days: guestExpiryDays(state.expiry),
    create: actions.create,
    revoke: actions.revoke,
    copy: () => actions.copy(rows),
  };
};
