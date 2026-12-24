/**
 * The server connection context shared across Lar's native Apple apps (iOS and tvOS).
 *
 * Reads the install's saved connection from its own keychain on launch; when none is saved, it
 * falls back to the server another Lar app on this device recorded in the shared keychain group
 * (either via a phone grant or a shared server address from a device-code sign-in).
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";

import type { Keychains } from "./keychains";
import {
  readConnection,
  readPhoneAccount,
  readSharedServer,
  sessionKeyFor,
  writeConnection,
  writeSharedServer,
} from "./records";
import { discoverServer } from "./server";
import type { ServerConnection } from "./server";

/** The phases that offer a retry when the server never answered this launch. */
export type RetriedPhase = "unreachable" | "offline";

/** The active server connection and the operations that change or retry it. */
export interface ConnectionState {
  /** Where the app connects, or null before anyone connected this install. */
  readonly connection: ServerConnection | null;
  /**
   * True while the app connects, on its first launch, to the server another Lar app on this device
   * recorded in the shared keychain group.
   */
  readonly joining: boolean;
  /**
   * Remembers a server and opens the app on it. Switching away from another server clears this
   * app's stored session on the previous server.
   */
  readonly connect: (connection: ServerConnection) => void;
  /** Forgets the server and this app's session on it, returning to the disconnected state. */
  readonly disconnect: () => void;
  /** Opens the server again from scratch when the previous launch could not reach it. */
  readonly reconnect: (from: RetriedPhase) => void;
  /** Incremented by `reconnect` and reset to 0 on another connection to remount the SDK client. */
  readonly attempt: number;
  /** The phase shown when `reconnect` last ran. */
  readonly retriedFrom: RetriedPhase;
}

/** Props for `ConnectionProvider`. */
export interface ConnectionProviderProps {
  /** Returns this app's private and shared keychains. */
  readonly keychains: () => Keychains;
  readonly children: ReactNode;
}

const ConnectionContext = createContext<ConnectionState | null>(null);

const joinableServerUrl = (keychains: Keychains): string | null =>
  readPhoneAccount(keychains.shared)?.server ?? readSharedServer(keychains.shared);

/**
 * Holds the app's server connection across launches and coordinates automatic server discovery
 * with sibling Lar apps through the shared keychain access group.
 */
export function ConnectionProvider({ keychains, children }: ConnectionProviderProps) {
  const [connection, setConnection] = useState<ServerConnection | null>(() =>
    readConnection(keychains().own),
  );

  const [joiningServer, setJoiningServer] = useState<string | null>(() =>
    connection === null ? joinableServerUrl(keychains()) : null,
  );

  const [attempt, setAttempt] = useState(0);
  const [retriedFrom, setRetriedFrom] = useState<RetriedPhase>("unreachable");
  const current = useRef(connection);
  const joining = joiningServer !== null;

  const connect = useCallback(
    (next: ServerConnection) => {
      const store = keychains();

      if (current.current !== null && current.current.mediaUrl !== next.mediaUrl) {
        store.own.write(sessionKeyFor(current.current.mediaUrl), null);
      }

      writeConnection(store.own, next);
      writeSharedServer(store.shared, next.mediaUrl);
      current.current = next;
      setConnection(next);
      setAttempt(0);
    },
    [keychains],
  );

  useEffect(() => {
    if (joiningServer === null) return undefined;

    const stop = new AbortController();

    const join = async () => {
      const result = await discoverServer(joiningServer);

      if (stop.signal.aborted) return;

      if (result.ok) connect(result.connection);

      setJoiningServer(null);
    };

    void join();

    return () => stop.abort();
  }, [joiningServer, connect]);

  const disconnect = useCallback(() => {
    const store = keychains();

    writeConnection(store.own, null);

    if (current.current !== null) {
      store.own.write(sessionKeyFor(current.current.mediaUrl), null);
    }

    current.current = null;
    setConnection(null);
    setAttempt(0);
  }, [keychains]);

  const reconnect = useCallback((from: RetriedPhase) => {
    setRetriedFrom(from);
    setAttempt((count) => count + 1);
  }, []);

  const value = useMemo<ConnectionState>(
    () => ({ connection, joining, connect, disconnect, reconnect, attempt, retriedFrom }),
    [connection, joining, connect, disconnect, reconnect, attempt, retriedFrom],
  );

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

/** Reads the active server connection state. Throws when called outside `ConnectionProvider`. */
export const useConnection = (): ConnectionState => {
  const value = useContext(ConnectionContext);

  if (value === null) throw new Error("useConnection must be used inside ConnectionProvider");

  return value;
};

/** Reads the connected server. Throws when called while disconnected. */
export const useServer = (): ServerConnection => {
  const { connection } = useConnection();

  if (connection === null) throw new Error("useServer must be used while connected");

  return connection;
};
