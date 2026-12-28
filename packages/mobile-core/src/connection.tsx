/**
 * The server connection context shared across Lar's native Apple apps (iOS and tvOS).
 *
 * Reads the install's saved connection from its own keychain on launch; when none is saved and the
 * install was not explicitly disconnected, it falls back to the server another Lar app on this
 * device recorded in the shared keychain group (either via a phone grant or a shared server
 * address from a device-code sign-in).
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
  readManuallyDisconnected,
  readPhoneAccount,
  readSharedServer,
  sessionKeyFor,
  writeConnection,
  writeManuallyDisconnected,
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
   * app's stored session there, unless the provider `keepsLeftSession`.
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
  /** Keeps the session on a server the app switches away from, so connecting back resumes it. */
  readonly keepsLeftSession?: boolean;
  /** Runs as someone leaves the server, whether or not they were signed in. */
  readonly onDisconnect?: () => void;
  readonly children: ReactNode;
}

const ConnectionContext = createContext<ConnectionState | null>(null);

/**
 * Returns the server URL another Lar app recorded in the shared keychain group when this install
 * has no saved connection and has not explicitly disconnected.
 */
export const initialJoinServerUrl = (store: Keychains): string | null => {
  if (readConnection(store.own) !== null) return null;

  if (readManuallyDisconnected(store.own)) return null;

  return readPhoneAccount(store.shared)?.server ?? readSharedServer(store.shared);
};

/**
 * Persists a connection to `next`, clearing any session held for a previous server unless
 * `keepsLeftSession`, clearing the explicit disconnect flag, and recording `next.mediaUrl` in the
 * shared keychain group.
 */
export const persistConnect = (
  store: Keychains,
  previous: ServerConnection | null,
  next: ServerConnection,
  keepsLeftSession = false,
): void => {
  if (!keepsLeftSession && previous !== null && previous.mediaUrl !== next.mediaUrl) {
    store.own.write(sessionKeyFor(previous.mediaUrl), null);
  }

  writeManuallyDisconnected(store.own, false);
  writeConnection(store.own, next);
  writeSharedServer(store.shared, next.mediaUrl);
};

/**
 * Clears this app's saved connection and session, marks it manually disconnected so relaunch does
 * not auto-rejoin, and preserves sibling apps' shared server record when keychain sharing is
 * active.
 */
export const persistDisconnect = (store: Keychains, previous: ServerConnection | null): void => {
  writeManuallyDisconnected(store.own, true);
  writeConnection(store.own, null);

  if (!store.sharesWithApps) {
    writeSharedServer(store.shared, null);
  }

  if (previous !== null) {
    store.own.write(sessionKeyFor(previous.mediaUrl), null);
  }
};

/**
 * Holds the app's server connection across launches and coordinates automatic server discovery
 * with sibling Lar apps through the shared keychain access group.
 */
export function ConnectionProvider({
  keychains,
  keepsLeftSession = false,
  onDisconnect,
  children,
}: ConnectionProviderProps) {
  const [connection, setConnection] = useState<ServerConnection | null>(() =>
    readConnection(keychains().own),
  );

  const [joiningServer, setJoiningServer] = useState<string | null>(() =>
    initialJoinServerUrl(keychains()),
  );

  const [attempt, setAttempt] = useState(0);
  const [retriedFrom, setRetriedFrom] = useState<RetriedPhase>("unreachable");
  const current = useRef(connection);
  const joinSeq = useRef(0);
  const joinAbort = useRef<AbortController | null>(null);
  const joining = joiningServer !== null;

  const cancelPendingJoin = useCallback(() => {
    joinSeq.current += 1;
    joinAbort.current?.abort();
    joinAbort.current = null;
    setJoiningServer(null);
  }, []);

  const applyConnection = useCallback(
    (next: ServerConnection) => {
      persistConnect(keychains(), current.current, next, keepsLeftSession);
      current.current = next;
      setConnection(next);
      setAttempt(0);
    },
    [keychains, keepsLeftSession],
  );

  const connect = useCallback(
    (next: ServerConnection) => {
      cancelPendingJoin();
      applyConnection(next);
    },
    [cancelPendingJoin, applyConnection],
  );

  useEffect(() => {
    if (joiningServer === null) return undefined;

    const seq = joinSeq.current;
    const stop = new AbortController();

    joinAbort.current = stop;

    const join = async () => {
      const result = await discoverServer(joiningServer);

      if (stop.signal.aborted || joinSeq.current !== seq) return;

      if (result.ok) applyConnection(result.connection);

      setJoiningServer(null);
    };

    void join();

    return () => {
      stop.abort();

      if (joinAbort.current === stop) joinAbort.current = null;
    };
  }, [joiningServer, applyConnection]);

  const disconnect = useCallback(() => {
    cancelPendingJoin();
    persistDisconnect(keychains(), current.current);
    current.current = null;
    onDisconnect?.();
    setConnection(null);
    setAttempt(0);
  }, [cancelPendingJoin, keychains, onDisconnect]);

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
