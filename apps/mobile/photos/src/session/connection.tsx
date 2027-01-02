import type { ServerConnection } from "@lar-media/mobile-core/server";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { ReactNode } from "react";

import { appKeychains } from "@/lib/keychains";
import { phone } from "@/upload/uploads";

import { openConnections } from "./connections";
import type { Connections, ConnectionView, LeftSession } from "./connections";

/** The connection and the ways to change it. */
export interface ConnectionControls
  extends ConnectionView, Pick<Connections, "openFirst" | "connect" | "disconnect" | "reconnect"> {}

const session: LeftSession = {
  forget: () => void phone.forget(),
  letGo: () => void phone.letGo(),
};

const ConnectionContext = createContext<ConnectionControls | null>(null);

/** Holds the app's connection, and joins the server another Lar app signed in to, if any. */
export function ConnectionProvider({ children }: { readonly children: ReactNode }) {
  const [connections] = useState(() => openConnections(appKeychains(), session));
  const view = useSyncExternalStore(connections.subscribe, connections.read);

  useEffect(() => {
    void connections.join();
  }, [connections]);

  const value = useMemo(() => {
    const { openFirst, connect, disconnect, reconnect } = connections;

    return { ...view, openFirst, connect, disconnect, reconnect };
  }, [connections, view]);

  return <ConnectionContext.Provider value={value}>{children}</ConnectionContext.Provider>;
}

/**
 * The connection and the ways to change it, for screens that work with or without a server.
 *
 * @throws When used outside `ConnectionProvider`, a programming error.
 */
export const useConnectionControls = (): ConnectionControls => {
  const controls = useContext(ConnectionContext);

  if (controls === null) throw new Error("useConnectionControls needs ConnectionProvider above it");

  return controls;
};

/** The connected server, and the ways to leave it or open it again. */
export interface Connection
  extends ServerConnection, Pick<ConnectionControls, "connect" | "disconnect" | "reconnect"> {}

/**
 * The connected server. Use it below the connected part of the app, where a server is known.
 *
 * @throws When no server is connected, a programming error.
 */
export const useConnection = (): Connection => {
  const { connection, connect, disconnect, reconnect } = useConnectionControls();

  if (connection === null) throw new Error("useConnection needs a connected server");

  return { ...connection, connect, disconnect, reconnect };
};
