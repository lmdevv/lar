import "../global.css";

import type { Landing } from "@lar-media/mobile-core/app-events";
import {
  AppEventsSender,
  ReportRenderErrors,
  useErrorRoute,
} from "@lar-media/mobile-core/app-events-react";
import type { RenderErrorFallback } from "@lar-media/mobile-core/app-events-react";
import { describeFailure } from "@lar-media/mobile-core/failure";
import { usePlatformStatus } from "@lar-media/sdk/react";
import {
  DarkTheme,
  DefaultTheme,
  ErrorBoundary,
  Stack,
  ThemeProvider,
  useSegments,
} from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { Alert, Platform, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useUniwind } from "uniwind";

import { StorageFullPrompt } from "@/components/downloads/storage-full-prompt";
import { ServerUnavailable } from "@/components/server-unavailable";
import { HeldHome } from "@/components/browse/held-home";
import { HeldTitleStates, TitleStatesProvider } from "@/components/browse/title-states";
import { Button } from "@/components/ui/button";
import { appEvents, useLaunchLanding } from "@/lib/app-events";
import { applyAppearance } from "@/lib/appearance";
import { displayHost } from "@lar-media/movies-core/local-network";
import { useSheetOptions } from "@/lib/sheet";
import { useThemeColor } from "@/lib/theme-color";
import { ConnectionProvider, useConnection, useServer } from "@/session/connection";
import { DownloadsProvider, useHasDownloads, useOfflinePerson } from "@/session/downloads";
import { OfflineContext } from "@/session/offline";
import { FirstRunProvider, useFirstRun, useHomeAfterSetup } from "@/session/first-run";
import { InviteLinks } from "@/session/invite-links";
import {
  isServersAnswer,
  returnsHome,
  waitsForServer,
  waitsToOpenDownloads,
} from "@/session/launch-offline";
import type { Offline } from "@/session/launch-offline";
import { PendingInviteProvider, usePendingInvite, useSettleInvite } from "@/session/pending-invite";
import { PersonContext } from "@/session/me";
import { SdkProvider } from "@/session/sdk-provider";
import { SessionPhaseContext, useLiveSessionPhase, useSettledPhase } from "@/session/session-phase";
import { SignInGate } from "@/session/sign-in";
import { CurrentSessionProvider } from "@/session/together";
import { useSignOut } from "@/session/viewer";
import type { SessionPhase } from "@/session/session-phase";

applyAppearance();

void SplashScreen.preventAutoHideAsync();

export { ErrorBoundary } from "expo-router";

function NavigationTheme({ children }: { readonly children: ReactNode }) {
  const { theme } = useUniwind();
  const background = useThemeColor("--color-bg");
  const card = useThemeColor("--color-surface");
  const text = useThemeColor("--color-text");
  const border = useThemeColor("--color-hairline");
  const primary = useThemeColor("--color-accent");
  const base = theme === "light" ? DefaultTheme : DarkTheme;

  return (
    <ThemeProvider
      value={{
        ...base,
        colors: { ...base.colors, background, card, text, border, primary, notification: primary },
      }}
    >
      {children}
    </ThemeProvider>
  );
}

const browseOrientation = Platform.OS === "ios" && Platform.isPad ? "default" : "portrait_up";

function RootStack({ phase }: { readonly phase: SessionPhase["kind"] | "offline" }) {
  const invite = usePendingInvite();
  const { theme } = useUniwind();

  useHomeAfterSetup(phase);

  const sheet = useSheetOptions();

  return (
    <Stack
      screenOptions={{
        headerShown: false,
        orientation: browseOrientation,
        statusBarStyle: theme === "light" ? "dark" : "light",
      }}
    >
      <Stack.Protected guard={phase === "disconnected"}>
        <Stack.Screen name="welcome" />
        <Stack.Screen name="connect" />
        <Stack.Screen name="connection-details" />
        <Stack.Screen name="open-invite" />
        <Stack.Screen name="unreachable" />
      </Stack.Protected>
      <Stack.Protected guard={phase === "signedOut" && invite.code !== null}>
        <Stack.Screen name="join" options={{ animation: "fade" }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "signedOut" && invite.code === null}>
        <Stack.Screen name="sign-in" />
        <Stack.Screen name="sign-in-code" />
      </Stack.Protected>
      {/* A route whose guard fails goes to the open route with the shortest name, so the scanner's
          name stays longer than welcome's and sign-in's, where those phases open. */}
      <Stack.Protected
        guard={
          phase === "disconnected" ||
          phase === "ready" ||
          (phase === "signedOut" && invite.code === null)
        }
      >
        <Stack.Screen name="scan-qr-code" />
        <Stack.Screen name="set-up-tv" />
      </Stack.Protected>
      <Stack.Protected guard={phase === "createOwner"}>
        <Stack.Screen name="create-owner" options={{ animation: "fade" }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "ready"}>
        <Stack.Screen name="(tabs)" options={{ animation: "fade" }} />
        <Stack.Screen name="title/[titleId]" />
        <Stack.Screen name="title/[titleId]/about" />
        <Stack.Screen name="title/[titleId]/seasons" options={sheet} />
        <Stack.Screen name="title/[titleId]/versions" options={sheet} />
        <Stack.Screen name="title/[titleId]/actions" options={sheet} />
        <Stack.Screen name="title/[titleId]/episode/[episodeId]" options={sheet} />
        <Stack.Screen name="you" />
        <Stack.Screen name="my-list" />
        <Stack.Screen name="playlists" />
        <Stack.Screen name="account" />
        <Stack.Screen name="change-password" />
        <Stack.Screen name="connected-server" options={sheet} />
        <Stack.Screen name="sign-out" options={sheet} />
        <Stack.Screen name="history" />
        <Stack.Screen name="history-entry" options={sheet} />
        <Stack.Screen name="settings/index" />
        <Stack.Screen name="settings/appearance" options={sheet} />
        <Stack.Screen name="settings/audio-subtitles" />
        <Stack.Screen name="settings/choose/[preference]" />
        <Stack.Screen name="settings/about" />
        <Stack.Screen name="settings/licenses" />
        <Stack.Screen name="settings/privacy" options={sheet} />
        <Stack.Screen name="devices/index" />
        <Stack.Screen name="api-keys/index" />
        <Stack.Screen name="api-keys/new" />
        <Stack.Screen name="api-keys/revoke" options={sheet} />
        <Stack.Screen name="api-keys/end-all" options={sheet} />
        <Stack.Screen name="devices/sign-out" options={sheet} />
        <Stack.Screen name="add-device" />
        <Stack.Screen name="approve-device/index" />
        <Stack.Screen name="approve-device/[userCode]" />
        <Stack.Screen name="collections" />
        <Stack.Screen name="collection/[collectionId]" />
        <Stack.Screen name="genre/[genre]" />
        <Stack.Screen name="person/[personId]" />
        <Stack.Screen name="together/index" />
        <Stack.Screen name="together/[link]" />
      </Stack.Protected>
      <Stack.Protected guard={phase === "offline"}>
        <Stack.Screen name="offline" options={{ animation: "fade" }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "ready" || phase === "offline"}>
        <Stack.Screen name="download/[downloadId]" />
        <Stack.Screen name="download/[downloadId]/actions" options={sheet} />
        <Stack.Screen name="download/[downloadId]/remove" options={sheet} />
        <Stack.Screen name="download/[downloadId]/storage-full" options={sheet} />
        <Stack.Screen name="download-settings/index" />
        <Stack.Screen name="download-settings/quality" options={sheet} />
        <Stack.Screen name="download-settings/remove-all" options={sheet} />
        <Stack.Screen name="download-settings/menu" options={sheet} />
        <Stack.Screen
          name="watch/[titleId]"
          options={{
            presentation: "fullScreenModal",
            animation: "fade",
            orientation: "landscape",
            statusBarHidden: true,
            autoHideHomeIndicator: true,
          }}
        />
      </Stack.Protected>
      <Stack.Protected guard={phase === "setup" || phase === "ready"}>
        <Stack.Screen name="owner" options={phase === "setup" ? { animation: "fade" } : {}} />
      </Stack.Protected>
    </Stack>
  );
}

/** Hides the splash screen over the launch's first screen, which `landing` names. */
function HideSplash({ landing }: { readonly landing: Landing }) {
  useLaunchLanding(landing);

  useEffect(() => {
    void SplashScreen.hideAsync();
  }, []);

  return null;
}

/** expo-router's error screen, over the splash screen when a launch fails before hiding it. */
const RenderFailed: RenderErrorFallback = (props) => {
  useEffect(() => {
    void SplashScreen.hideAsync();
  }, []);

  return <ErrorBoundary {...props} />;
};

/** Names the route pattern on screen, such as `/title/[titleId]`, in error reports. */
function ErrorRoute() {
  useErrorRoute(appEvents, `/${useSegments().join("/")}`);

  return null;
}

const SLOW_LOAD_MS = 8000;

/** How long a launch waits for the server before it opens on the downloads, as music does (D11). */
const OFFLINE_AFTER_MS = 2500;

const useSlowLoad = (loading: boolean): boolean => {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    if (!loading) return undefined;
    const timer = setTimeout(() => setSlow(true), SLOW_LOAD_MS);

    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [loading]);

  return slow;
};

function ConnectionTrouble({
  description,
  retry,
  onDownloads,
}: {
  readonly description?: string;
  readonly retry?: () => void;
  readonly onDownloads?: (() => void) | undefined;
}) {
  const { disconnect } = useConnection();
  const server = useServer();
  const signOut = useSignOut();

  return (
    <>
      <HideSplash landing="elsewhere" />
      <ServerUnavailable
        description={description ?? `${displayHost(server.mediaUrl)} is unavailable.`}
        onRetry={retry}
        onChangeServer={disconnect}
        extra={
          <>
            {onDownloads === undefined ? null : (
              <Button label="Go to Downloads" variant="secondary" onPress={onDownloads} />
            )}
            <Button
              label="Sign Out"
              variant="plain"
              onPress={() => {
                void signOut().catch((cause: unknown) => {
                  Alert.alert("Couldn’t Sign Out", describeFailure(cause));
                });
              }}
            />
          </>
        }
      />
    </>
  );
}

/**
 * Opens Home's queries and the person's list and history as soon as the session is signed in, in
 * the same batch as `core.auth.sessions.current`, and keeps them open, so Home and the title
 * states find their answers, or the ones this phone saved, when the stack mounts them. Off while
 * signed out, while the owner sets up the server (the owner screens show then, not Home), and in
 * offline mode.
 */
function HeldLaunch({ offline }: { readonly offline: boolean }) {
  const status = usePlatformStatus();
  const settingUp = useFirstRun().active;

  if (status !== "signedIn" || settingUp || offline) return null;

  return (
    <>
      <HeldHome />
      <HeldTitleStates />
    </>
  );
}

/** Whether the server has answered who is signed in, or that no one is, since the app opened. */
const useHeardFromServer = (answered: boolean): boolean => {
  const [heard, setHeard] = useState(answered);

  if (answered && !heard) setHeard(true);

  return heard || answered;
};

function ConnectedScreens({
  offline,
  onOffline,
}: {
  readonly offline: Offline;
  readonly onOffline: (offline: Offline) => void;
}) {
  const phase = useLiveSessionPhase();
  const settled = useSettledPhase(phase);
  const offlinePerson = useOfflinePerson();
  const waiting = waitsForServer(phase);

  const launch = {
    heard: useHeardFromServer(isServersAnswer(phase)),
    waiting,
    hasDownloads: useHasDownloads(),
    onDownloadsList: useSegments()[0] === "offline",
    offline,
  };

  const opensDownloads = waitsToOpenDownloads(launch);
  const leavesDownloads = returnsHome(launch);

  useEffect(() => {
    if (!opensDownloads) return undefined;
    const timer = setTimeout(() => onOffline("silent"), OFFLINE_AFTER_MS);

    return () => clearTimeout(timer);
  }, [opensDownloads, onOffline]);

  useEffect(() => {
    if (leavesDownloads) onOffline("no");
  }, [leavesDownloads, onOffline]);

  useSettleInvite(settled);
  const slow = useSlowLoad(waiting);
  const signedIn = settled?.kind === "ready" || settled?.kind === "setup" ? settled.me : null;

  const person = useMemo(
    () => (signedIn === null ? null : { userId: signedIn.userId, username: signedIn.username }),
    [signedIn],
  );

  const offlineMode = useMemo(
    () => ({
      leave: () => {
        onOffline("no");

        if (phase.kind === "unavailable") phase.retry();
      },
    }),
    [onOffline, phase],
  );

  if (offline !== "no" && offlinePerson !== null) {
    return (
      <OfflineContext.Provider value={offlineMode}>
        <PersonContext.Provider value={offlinePerson}>
          <HideSplash landing="home" />
          <TitleStatesProvider>
            <RootStack phase="offline" />
          </TitleStatesProvider>
        </PersonContext.Provider>
      </OfflineContext.Provider>
    );
  }

  const toDownloads = offlinePerson === null ? undefined : () => onOffline("chosen");
  let trouble: ReactNode = null;

  if (phase.kind === "unavailable") {
    trouble = (
      <ConnectionTrouble
        description={describeFailure(phase.cause)}
        retry={phase.retry}
        onDownloads={toDownloads}
      />
    );
  } else if (waiting && slow) {
    trouble = <ConnectionTrouble onDownloads={toDownloads} />;
  }

  if (settled === null) return trouble;

  return (
    <SessionPhaseContext.Provider value={settled}>
      <PersonContext.Provider value={person}>
        <HideSplash landing={settled.kind === "ready" ? "home" : "elsewhere"} />
        <TitleStatesProvider>
          {settled.kind === "ready" ? (
            <CurrentSessionProvider>
              <RootStack phase={settled.kind} />
              <StorageFullPrompt />
            </CurrentSessionProvider>
          ) : (
            <RootStack phase={settled.kind} />
          )}
        </TitleStatesProvider>
        {trouble === null ? null : (
          <View className="absolute inset-0" accessibilityViewIsModal>
            {trouble}
          </View>
        )}
      </PersonContext.Provider>
    </SessionPhaseContext.Provider>
  );
}

function ConnectedApp() {
  const offlinePerson = useOfflinePerson();
  const [offline, setOffline] = useState<Offline>("no");

  return (
    <>
      <HeldLaunch offline={offline !== "no" && offlinePerson !== null} />
      <ConnectedScreens offline={offline} onOffline={setOffline} />
    </>
  );
}

function App() {
  const { connection, joining } = useConnection();

  if (joining) return null;

  if (connection === null) {
    return (
      <>
        <HideSplash landing="elsewhere" />
        <RootStack phase="disconnected" />
      </>
    );
  }

  return (
    <SdkProvider key={connection.convexUrl} connection={connection}>
      <AppEventsSender events={appEvents} mediaUrl={connection.mediaUrl} />
      <ReportRenderErrors events={appEvents} fallback={RenderFailed}>
        <SignInGate>
          <FirstRunProvider>
            <DownloadsProvider>
              <ConnectedApp />
            </DownloadsProvider>
          </FirstRunProvider>
        </SignInGate>
      </ReportRenderErrors>
    </SdkProvider>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ErrorRoute />
      <NavigationTheme>
        <ConnectionProvider>
          <PendingInviteProvider>
            <InviteLinks />
            <App />
          </PendingInviteProvider>
        </ConnectionProvider>
      </NavigationTheme>
    </GestureHandlerRootView>
  );
}
