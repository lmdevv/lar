/**
 * Top-level TV session orchestration combining server connection, SDK client, shared-device
 * picker state, and device-code sign-in for Lar Movies TV.
 */
import { AppEventsSender, ReportRenderErrors } from "@lar-media/mobile-core/app-events-react";
import { ConnectionProvider, useConnection } from "@lar-media/mobile-core/connection";
import { mobileDeviceName } from "@lar-media/mobile-core/device-name";
import { describeFailure, isFailure } from "@lar-media/mobile-core/failure";
import { readAppRecord, sessionKeyFor } from "@lar-media/mobile-core/records";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { deriveTvSessionPhase } from "@lar-media/mobile-core/shared-device";
import type { TvSessionPhase } from "@lar-media/mobile-core/shared-device";
import { useSharedDevicePicker } from "@lar-media/mobile-core/shared-device-react";
import type { SharedDevicePickerControls } from "@lar-media/mobile-core/shared-device-react";
import { SignInGate, useMobileSignIn, useSigningIn } from "@lar-media/mobile-core/sign-in-react";
import type { SignIns } from "@lar-media/mobile-core/sign-in-react";
import { signInUrlFor } from "@lar-media/sdk/promise";
import {
  PlatformProvider,
  usePlatform,
  usePlatformQuery,
  usePlatformStatus,
} from "@lar-media/sdk/react";
import { tvRenderErrorFallback } from "@lar-media/tv-ui/layout";
import { settledTvPhase } from "@lar-media/tv-ui/session-phase";
import type { SettledTvPhase } from "@lar-media/tv-ui/session-phase";
import { TvSetupProvider } from "@lar-media/tv-ui/tv-setup";
import * as Device from "expo-device";
import * as SplashScreen from "expo-splash-screen";
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";

import { appEvents } from "@/lib/app-events";
import { appKeychains } from "@/lib/keychains";

/** Session state and actions available to every screen in Lar Movies TV. */
export interface TvSessionState {
  readonly phase: TvSessionPhase;
  /** Last settled route phase, held across transient loading states so sign-in never unmounts. */
  readonly settled: SettledTvPhase | null;
  readonly errorMessage: string | null;
  readonly signIns: SignIns | null;
  readonly pickerControls: SharedDevicePickerControls | null;
  readonly signOut: () => Promise<void>;
  readonly disconnect: () => void;
  readonly retryConnection: () => void;
}

const TvSessionContext = createContext<TvSessionState | null>(null);

const deviceNameForTv = (): string =>
  mobileDeviceName(Device.deviceName, Device.modelName ?? "Apple TV", "Movies");

function ConnectedTvSession({
  server,
  children,
}: {
  readonly server: ServerConnection;
  readonly children: ReactNode;
}) {
  const { disconnect, reconnect } = useConnection();
  const platform = usePlatform();
  const authStatus = usePlatformStatus();
  const signingIn = useSigningIn();
  const keychains = appKeychains();

  const [deviceCode, setDeviceCode] = useState<string | null>(
    () => readAppRecord(keychains.own, server.mediaUrl).device,
  );

  useEffect(() => {
    setDeviceCode(readAppRecord(keychains.own, server.mediaUrl).device);
  }, [keychains.own, server.mediaUrl, authStatus, signingIn]);

  const pickerControls = useSharedDevicePicker(deviceCode);

  const phone = useMemo(
    () => ({
      own: keychains.own,
      shared: keychains.shared,
      server: server.mediaUrl,
      deviceName: deviceNameForTv(),
    }),
    [keychains, server.mediaUrl],
  );

  const signIns = useMobileSignIn(phone);

  const sessionQuery = usePlatformQuery(
    platform.core.auth.sessions.current,
    ...(authStatus === "signedIn" ? ([] as const) : (["skip"] as const)),
  );

  const sessionFailed =
    authStatus === "signedIn" &&
    sessionQuery.status === "error" &&
    !isFailure(sessionQuery.error, "Unauthenticated");

  const activeUser = useMemo(
    () =>
      sessionQuery.status === "success"
        ? { userId: sessionQuery.data.userId, username: sessionQuery.data.username }
        : null,
    [sessionQuery],
  );

  const phase = useMemo(
    () =>
      deriveTvSessionPhase({
        connection: server,
        joining: false,
        unreachable: sessionFailed,
        authStatus,
        // Hold the post-sign-in gate only once the session opens so QR polling stays on signedOut.
        signingIn: authStatus === "signedIn" && signingIn,
        deviceCode,
        pickerStatus: pickerControls.pickerStatus,
        picker: pickerControls.picker,
        activeUser,
      }),
    [
      server,
      sessionFailed,
      authStatus,
      signingIn,
      deviceCode,
      pickerControls.pickerStatus,
      pickerControls.picker,
      activeUser,
    ],
  );

  const signedIn = authStatus === "signedIn";

  const [settled, setSettled] = useState<SettledTvPhase | null>(() =>
    settledTvPhase(phase, null, signedIn),
  );

  const nextSettled = settledTvPhase(phase, settled, signedIn);

  if (nextSettled !== settled) setSettled(nextSettled);

  const errorMessage = sessionFailed
    ? describeFailure(sessionQuery.error)
    : phase.kind === "unreachable"
      ? (pickerControls.error ?? server.mediaUrl)
      : null;

  const value = useMemo<TvSessionState>(
    () => ({
      phase,
      settled: nextSettled,
      errorMessage,
      signIns,
      pickerControls,
      signOut: async () => {
        await platform.session.signOut();
      },
      disconnect,
      retryConnection: () => {
        setDeviceCode(readAppRecord(keychains.own, server.mediaUrl).device);

        if (sessionQuery.status === "error") sessionQuery.retry();
        pickerControls.retryPicker();

        if (!sessionFailed && pickerControls.pickerStatus !== "error") {
          reconnect("unreachable");
        }
      },
    }),
    [
      phase,
      nextSettled,
      errorMessage,
      signIns,
      pickerControls,
      platform.session,
      disconnect,
      sessionQuery,
      sessionFailed,
      reconnect,
      keychains.own,
      server.mediaUrl,
    ],
  );

  return <TvSessionContext.Provider value={value}>{children}</TvSessionContext.Provider>;
}

const RenderFailed = tvRenderErrorFallback(() => {
  void SplashScreen.hideAsync();
});

function TvSessionBridge({ children }: { readonly children: ReactNode }) {
  const { connection, joining, disconnect, reconnect, attempt } = useConnection();

  const disconnectedValue = useMemo<TvSessionState>(
    () => ({
      phase: joining ? { kind: "joining" } : { kind: "disconnected" },
      settled: joining ? null : { kind: "disconnected" },
      errorMessage: null,
      signIns: null,
      pickerControls: null,
      signOut: async () => undefined,
      disconnect,
      retryConnection: () => reconnect("unreachable"),
    }),
    [joining, disconnect, reconnect],
  );

  if (connection === null) {
    return (
      <TvSessionContext.Provider value={disconnectedValue}>
        <ReportRenderErrors events={appEvents} fallback={RenderFailed}>
          {children}
        </ReportRenderErrors>
      </TvSessionContext.Provider>
    );
  }

  return (
    <PlatformProvider
      key={`${connection.mediaUrl}:${String(attempt)}`}
      url={connection.convexUrl}
      signInUrl={signInUrlFor(connection.mediaUrl)}
      storage={appKeychains().sessions}
      storageKey={sessionKeyFor(connection.mediaUrl)}
    >
      <AppEventsSender events={appEvents} mediaUrl={connection.mediaUrl} />
      <ReportRenderErrors events={appEvents} fallback={RenderFailed}>
        <SignInGate>
          <ConnectedTvSession server={connection}>{children}</ConnectedTvSession>
        </SignInGate>
      </ReportRenderErrors>
    </PlatformProvider>
  );
}

/** Root provider for Lar Movies TV's connection, SDK client, and session lifecycle. */
export function TvSessionProvider({ children }: { readonly children: ReactNode }) {
  return (
    <ConnectionProvider keychains={appKeychains} onDisconnect={appEvents.signedOut}>
      <TvSetupProvider scheme="movies" tvName={deviceNameForTv()}>
        <TvSessionBridge>{children}</TvSessionBridge>
      </TvSetupProvider>
    </ConnectionProvider>
  );
}

/** Reads the active TV session state. Throws outside `TvSessionProvider`. */
export const useTvSession = (): TvSessionState => {
  const value = useContext(TvSessionContext);

  if (value === null) throw new Error("useTvSession must be used inside TvSessionProvider");

  return value;
};
