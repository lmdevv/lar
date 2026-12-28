/**
 * Shared Apple TV QR setup context bridging the Connect screen and the Device Sign-In screen.
 *
 * Mount `TvSetupProvider` between `ConnectionProvider` and `TvSessionBridge` so the encrypted
 * local link stays open across the transition from disconnected to signed-out sign-in.
 */
import { useConnection } from "@lar-media/mobile-core/connection";
import { expoLocalLinks } from "@lar-media/mobile-core/expo-local-links";
import type { TvSetupScheme } from "@lar-media/mobile-core/tv-setup-link";
import { useTvSetup } from "@lar-media/mobile-core/tv-setup-react";
import type { TvSetupHandle } from "@lar-media/mobile-core/tv-setup-react";
import { createContext, useContext } from "react";
import type { ReactNode } from "react";

const INERT_TV_SETUP: TvSetupHandle = {
  state: { kind: "off" },
  sendUserCode: () => undefined,
  connected: () => undefined,
  end: () => undefined,
};

const TvSetupContext = createContext<TvSetupHandle>(INERT_TV_SETUP);

/** Props for `TvSetupProvider`. */
export interface TvSetupProviderProps {
  /** URL scheme advertised in the Connect QR code (`movies` or `music`). */
  readonly scheme: TvSetupScheme;
  /** Human-readable name shown on the iPhone when confirming TV setup. */
  readonly tvName: string;
  readonly children: ReactNode;
}

/**
 * Holds the Apple TV's local QR setup listener and active handoff link across server connection
 * and device sign-in.
 */
export function TvSetupProvider({ scheme, tvName, children }: TvSetupProviderProps) {
  const { connection, joining, connect } = useConnection();

  const setup = useTvSetup({
    links: expoLocalLinks,
    scheme,
    tvName,
    hasServer: connection !== null || joining,
    onConnect: connect,
  });

  return <TvSetupContext.Provider value={setup}>{children}</TvSetupContext.Provider>;
}

/** Reads the active Apple TV QR setup state and actions. */
export const useTvSetupContext = (): TvSetupHandle => useContext(TvSetupContext);
