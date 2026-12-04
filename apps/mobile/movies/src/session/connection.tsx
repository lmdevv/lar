import {
  readConnection,
  readPhoneAccount,
  sessionKeyFor,
  writeConnection,
} from "@lar-media/mobile-core/records";
import { discoverServer } from "@lar-media/mobile-core/server";
import type { ServerConnection } from "@lar-media/mobile-core/server";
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

import { appKeychains } from "@/lib/keychains";

/** The connection and the ways to change it. */
export interface ConnectionState {
  /** Where the app connects, or null before anyone connected this install. */
  readonly connection: ServerConnection | null;
  /**
   * True while the app connects, on its first launch, to the server another Lar app on the
   * phone signed in to, as the shared keychain names it (D48).
   */
  readonly joining: boolean;
  /**
   * Remembers a server and opens the app on it. A switch from another server leaves that one as
   * `disconnect` does, forgetting this app's session there.
   */
  readonly connect: (connection: ServerConnection) => void;
  /** Forgets the server and this app's session on it, back to the welcome screen. */
  readonly disconnect: () => void;
}

const ConnectionContext = createContext<ConnectionState | null>(null);

/** Forgets this app's session on `server`, as leaving it does. */
const leave = (server: ServerConnection | null) => {
  if (server !== null) appKeychains().own.write(sessionKeyFor(server.mediaUrl), null);
};

/**
 * Holds the connection, starting from the one this install remembers. An install that remembers
 * none joins the server the phone's shared keychain names, if another app signed in there.
 */
export function ConnectionProvider({ children }: { readonly children: ReactNode }) {
  const [connection, setConnection] = useState<ServerConnection | null>(() =>
    readConnection(appKeychains().own),
  );

  // The account another Lar app on the phone signed in to, which an install that remembers no
  // server joins.
  const [joinable] = useState(() =>
    connection === null ? readPhoneAccount(appKeychains().shared) : null,
  );

  const [joining, setJoining] = useState(joinable !== null);
  const current = useRef(connection);

  const connect = useCallback((next: ServerConnection) => {
    if (current.current?.mediaUrl !== next.mediaUrl) leave(current.current);

    writeConnection(appKeychains().own, next);
    current.current = next;
    setConnection(next);
  }, []);

  useEffect(() => {
    if (!joining || joinable === null) return undefined;

    const stop = new AbortController();

    const join = async () => {
      const result = await discoverServer(joinable.server);

      if (stop.signal.aborted) return;

      if (result.ok) connect(result.connection);

      setJoining(false);
    };

    void join();

    return () => stop.abort();
  }, [joining, joinable, connect]);

  const disconnect = useCallback(() => {
    writeConnection(appKeychains().own, null);
    leave(current.current);
    current.current = null;
    setConnection(null);
  }, []);

  const value = useMemo(
    () => ({ connection, joining, connect, disconnect }),
    [connection, joining, connect, disconnect],
  );

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

/**
 * The app's server connection.
 *
 * @throws When used outside `ConnectionProvider`, a programming error.
 */
export const useConnection = (): ConnectionState => {
  const state = useContext(ConnectionContext);

  if (state === null) throw new Error("useConnection must be used inside ConnectionProvider");

  return state;
};

/**
 * The connected server. Use only below the connected part of the app.
 *
 * @throws When no server is connected, a programming error.
 */
export const useServer = (): ServerConnection => {
  const { connection } = useConnection();

  if (connection === null) throw new Error("useServer must be used once a server is connected");

  return connection;
};
