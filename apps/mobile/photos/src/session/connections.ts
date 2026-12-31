import type { Keychains } from "@lar-media/mobile-core/keychains";
import {
  readConnection,
  readPhoneAccount,
  sessionKeyFor,
  writeConnection,
} from "@lar-media/mobile-core/records";
import { discoverServer } from "@lar-media/mobile-core/server";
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
  /** Remembers a server and opens the app on it, in place of the one it was joining. */
  readonly connect: (connection: ServerConnection) => void;
  /** Forgets the server and this app's session on it, back to Welcome. */
  readonly disconnect: () => void;
  /** Opens the server again from scratch, as Try again does when it never answered. */
  readonly reconnect: () => void;
}

/**
 * The connection this install remembers in its own keychain. An install that remembers none has
 * the server the phone's shared keychain names to join, if another app signed in there.
 */
export const openConnections = ({
  own,
  shared,
}: Pick<Keychains, "own" | "shared">): Connections => {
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

  const connect = (connection: ServerConnection) => {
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
      const left = view.connection;

      writeConnection(own, null);

      if (left !== null) own.write(sessionKeyFor(left.mediaUrl), null);

      show({ connection: null, joining: false, attempt: 0 });
    },
    reconnect: () => show({ ...view, attempt: view.attempt + 1 }),
  };
};
