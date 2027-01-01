import "../global.css";

import {
  AppEventsSender,
  ReportRenderErrors,
  useErrorRoute,
} from "@lar-media/mobile-core/app-events-react";
import type { RenderErrorFallback } from "@lar-media/mobile-core/app-events-react";
import { SignInGate } from "@lar-media/mobile-core/sign-in-react";
import {
  DarkTheme,
  DefaultTheme,
  ErrorBoundary,
  Stack,
  ThemeProvider,
  useSegments,
} from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useEffect } from "react";
import type { ReactNode } from "react";
import { StatusBar, useWindowDimensions, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { useUniwind } from "uniwind";

import { EntryLinksProvider, OpenEntryLink } from "@/components/entry/entry-links";
import { appEvents } from "@/lib/app-events";
import { applyAppearance } from "@/lib/appearance";
import { useHeaderOptions } from "@/lib/header";
import type { SettledPhase } from "@/lib/session-phase";
import { useForgetPictures } from "@/library/kept-pictures";
import { clearOutgoing } from "@/outgoing/phone";
import { useThemeColor } from "@/lib/theme-color";
import { ConnectionProvider, useConnectionControls } from "@/session/connection";
import { SdkProvider } from "@/session/sdk-provider";
import { SessionPhaseContext, useSettledPhase } from "@/session/session-phase";

applyAppearance();

clearOutgoing();

void SplashScreen.preventAutoHideAsync();

export { ErrorBoundary } from "expo-router";

function NavigationTheme({ children }: { readonly children: ReactNode }) {
  const { theme } = useUniwind();
  const background = useThemeColor("--color-bg");
  const text = useThemeColor("--color-text");
  const border = useThemeColor("--color-hairline");
  const primary = useThemeColor("--color-accent-text");
  const base = theme === "dark" ? DarkTheme : DefaultTheme;

  return (
    <ThemeProvider
      value={{
        ...base,
        colors: { background, card: background, text, border, primary, notification: primary },
      }}
    >
      {children}
    </ThemeProvider>
  );
}

const FIRST_SCREEN = {
  disconnected: "/welcome",
  signedOut: "/sign-in",
  needsOwner: "/server-setup",
  unreachable: "/unreachable",
  withoutPhotos: "/without-photos",
  ready: "/",
} as const satisfies Record<SettledPhase["kind"], string>;

/**
 * The widest window whose large title starts where the screen's column does, `max-w-readable` in
 * `global.css`. In a wider one the column is centered, and so is the title.
 */
const LARGE_TITLE_UP_TO = 560;

function RootStack({ phase }: { readonly phase: SettledPhase["kind"] }) {
  const header = useHeaderOptions();
  const first = FIRST_SCREEN[phase];
  const large = { headerLargeTitleEnabled: useWindowDimensions().width <= LARGE_TITLE_UP_TO };

  useForgetPictures(phase);

  return (
    <Stack screenOptions={header}>
      <Stack.Protected guard={phase === "disconnected"} redirectTo={first}>
        <Stack.Screen name="(entry)/welcome" options={{ headerShown: false }} />
        <Stack.Screen name="(entry)/connect" options={{ title: "Connect", ...large }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "signedOut"} redirectTo={first}>
        <Stack.Screen name="(entry)/sign-in" options={{ title: "Sign in", ...large }} />
        <Stack.Screen name="(entry)/sign-in-code" options={{ title: "Sign in with a code" }} />
        <Stack.Screen name="(entry)/invite/[code]" options={{ title: "You’re invited" }} />
        <Stack.Screen name="(entry)/reset/[token]" options={{ title: "Reset password" }} />
      </Stack.Protected>
      <Stack.Protected
        guard={phase === "disconnected" || phase === "signedOut" || phase === "ready"}
        redirectTo={first}
      >
        <Stack.Screen name="scan-qr-code" options={{ title: "Scan QR code" }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "needsOwner"} redirectTo={first}>
        <Stack.Screen
          name="(entry)/server-setup"
          options={{ headerShown: false, animation: "fade" }}
        />
      </Stack.Protected>
      <Stack.Protected guard={phase === "signedOut" || phase === "needsOwner"} redirectTo={first}>
        <Stack.Screen name="(entry)/change-server" options={{ title: "Connect", ...large }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "unreachable"} redirectTo={first}>
        <Stack.Screen name="unreachable" options={{ headerShown: false, animation: "fade" }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "withoutPhotos"} redirectTo={first}>
        <Stack.Screen name="without-photos" options={{ headerShown: false, animation: "fade" }} />
      </Stack.Protected>
      <Stack.Protected guard={phase === "ready"} redirectTo={first}>
        <Stack.Screen name="(app)" options={{ headerShown: false, animation: "fade" }} />
      </Stack.Protected>
    </Stack>
  );
}

/** Hides the splash screen over the launch's first screen. */
function HideSplash() {
  useEffect(() => {
    void SplashScreen.hideAsync();
  }, []);

  return null;
}

/** expo-router's error screen, over the splash screen when a launch fails before hiding it. */
const RenderFailed: RenderErrorFallback = (props) => (
  <>
    <HideSplash />
    <ErrorBoundary {...props} />
  </>
);

/** Names the route pattern on screen, such as `/approve-device/[userCode]`, in error reports. */
function ErrorRoute() {
  useErrorRoute(appEvents, `/${useSegments().join("/")}`);

  return null;
}

function ConnectedApp() {
  const phase = useSettledPhase();

  // OpenEntryLink comes after the screens, whose navigation it follows, and is there under the
  // splash too, so a link opened at launch starts waiting for the server at once.
  return (
    <>
      {phase === null ? (
        <View className="flex-1 bg-bg" />
      ) : (
        <SessionPhaseContext value={phase}>
          <HideSplash />
          <RootStack phase={phase.kind} />
        </SessionPhaseContext>
      )}
      <OpenEntryLink phase={phase} />
    </>
  );
}

function App() {
  const { connection, joining, attempt } = useConnectionControls();

  if (joining) return <View className="flex-1 bg-bg" />;

  if (connection === null) {
    return (
      <>
        <HideSplash />
        <RootStack phase="disconnected" />
      </>
    );
  }

  return (
    <SdkProvider key={`${connection.mediaUrl}#${String(attempt)}`} connection={connection}>
      <AppEventsSender events={appEvents} mediaUrl={connection.mediaUrl} />
      <ReportRenderErrors events={appEvents} fallback={RenderFailed}>
        <SignInGate>
          <ConnectedApp />
        </SignInGate>
      </ReportRenderErrors>
    </SdkProvider>
  );
}

function ThemedStatusBar() {
  const { theme } = useUniwind();

  return <StatusBar barStyle={theme === "dark" ? "light-content" : "dark-content"} />;
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ErrorRoute />
      <ThemedStatusBar />
      <NavigationTheme>
        <ConnectionProvider>
          <EntryLinksProvider>
            <App />
          </EntryLinksProvider>
        </ConnectionProvider>
      </NavigationTheme>
    </GestureHandlerRootView>
  );
}
