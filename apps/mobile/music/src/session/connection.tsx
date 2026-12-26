import {
  ConnectionProvider as CoreConnectionProvider,
  useConnection as useCoreConnection,
  useServer,
} from "@lar-media/mobile-core/connection";
import type { ConnectionState, RetriedPhase } from "@lar-media/mobile-core/connection";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import type { ReactNode } from "react";

import { appKeychains } from "@/lib/keychains";

export { useServer };

/** The active server connection controls for the music app. */
export type ConnectionControls = ConnectionState;

/**
 * Holds the app's server connection backed by the music app's keychains. A switch to another server
 * keeps the session on the old one, so connecting back resumes it (ADR 0020).
 */
export function ConnectionProvider({ children }: { readonly children: ReactNode }) {
  return (
    <CoreConnectionProvider keychains={appKeychains} keepsLeftSession>
      {children}
    </CoreConnectionProvider>
  );
}

/**
 * The connection and the ways to change it, for screens that work with or without a server.
 *
 * @throws When used outside `ConnectionProvider`, a programming error.
 */
export const useConnectionControls = (): ConnectionControls => useCoreConnection();

/** Connected server addresses together with actions to switch, disconnect, or retry. */
export interface Connection extends ServerConnection {
  readonly connect: (connection: ServerConnection) => void;
  readonly disconnect: () => void;
  readonly reconnect: (from: RetriedPhase) => void;
}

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
