import type { Keychains } from "@lar-media/mobile-core/keychains";
import { readConnection, readPhoneAccount, writeConnection } from "@lar-media/mobile-core/records";
import { discoverServer, sameServer } from "@lar-media/mobile-core/server";
import type { ServerConnection } from "@lar-media/mobile-core/server";

/** Where the app connects, as its screens follow it. */
export interface ConnectionView {
  /** Where the app connects, or null before anyone connected this install. */
  readonly connection: ServerConnection | null;
  /**
   * True while the app connects, on its first launch, to the server another Lar app on the phone
   * signed in to, as the shared keychain names it (D48).
   */
  readonly joining: boolean;
  /**
   * Bumped by `reconnect`, and back to 0 on another connection; the platform client is keyed by
   * it, so a new client replaces the old.
   */
  readonly attempt: number;
}

/** The app's connection, kept outside React, and the ways to change it. */
export interface Connections {
  readonly read: () => ConnectionView;
  /** Calls `listener` on every change until the returned function runs. */
  readonly subscribe: (listener: () => void) => () => void;
  /** Finds the server another Lar app signed in to and connects to it, when there is one to join. */
  readonly join: () => Promise<void>;
  /**
   * Runs `open`, which may connect to a server the person asked for. The join waits for it, so
   * their server comes first however fast each answers, and the join goes on if `open` connects
   * to none.
   */
  readonly openFirst: (open: () => Promise<void>) => Promise<void>;
  /**
   * Remembers a server and opens the app on it, in place of the one it was joining. The session on
   * the one before, and what was to be sent there, end as in `disconnect`. At a second address of the
   * same server only the session ends, and the photos wait for the same person to sign in there.
   */
  readonly connect: (connection: ServerConnection) => void;
  /** Forgets the server, this app's session on it, and what it was to send there, back to Welcome. */
  readonly disconnect: () => void;
  /** Opens the server again from scratch, as Try again does when it never answered. */
  readonly reconnect: () => void;
}

/** This app's session, as a change of the server ends it. */
export interface LeftSession {
  /** Forgets it, and the photos it has on their way. */
  readonly forget: () => void;
  /** Ends it, and keeps the photos for the same person. */
  readonly letGo: () => void;
}

/**
 * Whether the photos on their way stay when the app goes from one server to the other. A server names
 * the same address of its core at each of its own, unless it names none of use to a phone
 * (`reachableUrl`). Then it counts as another server.
 */
export const keepsPhotos = (from: ServerConnection, to: ServerConnection): boolean =>
  sameServer(from.mediaUrl, to.mediaUrl) || sameServer(from.convexUrl, to.convexUrl);

/**
 * The connection this install remembers in its own keychain. An install that remembers none has
 * the server the phone's shared keychain names to join, if another app signed in there.
 */
export const openConnections = (
  { own, shared }: Pick<Keychains, "own" | "shared">,
  session: LeftSession,
): Connections => {
  const remembered = readConnection(own);
  const account = remembered === null ? readPhoneAccount(shared) : null;
  const listeners = new Set<() => void>();

  let view: ConnectionView = { connection: remembered, joining: account !== null, attempt: 0 };
  let opening = 0;
  /** What the join found: null for no server, undefined until it knows. */
  let found: ServerConnection | null | undefined;

  const show = (next: ConnectionView) => {
    view = next;

    for (const listener of listeners) listener();
  };

  const leaveFor = (from: ServerConnection, to: ServerConnection) => {
    if (sameServer(from.mediaUrl, to.mediaUrl)) return;

    if (keepsPhotos(from, to)) session.letGo();
    else session.forget();
  };

  const connect = (connection: ServerConnection) => {
    if (view.connection !== null) leaveFor(view.connection, connection);

    writeConnection(own, connection);
    show({ connection, joining: false, attempt: 0 });
  };

  const settleJoin = () => {
    if (!view.joining || found === undefined || opening > 0) return;

    if (found === null) show({ ...view, joining: false });
    else connect(found);
  };

  return {
    read: () => view,
    subscribe: (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    join: async () => {
      if (account === null) return;

      const result = await discoverServer(account.server);

      found = result.ok ? result.connection : null;
      settleJoin();
    },
    openFirst: async (open) => {
      opening += 1;

      try {
        await open();
      } finally {
        opening -= 1;
        settleJoin();
      }
    },
    connect,
    disconnect: () => {
      writeConnection(own, null);
      session.forget();
      show({ connection: null, joining: false, attempt: 0 });
    },
    reconnect: () => show({ ...view, attempt: view.attempt + 1 }),
  };
};
