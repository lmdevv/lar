import { useErrorRoute } from "@lar-media/mobile-core/app-events-react";
import { displayHost } from "@lar-media/mobile-core/server";
import { useTvFonts } from "@lar-media/tv-ui/fonts";
import { TvLoading, TvMessage, TvScreen } from "@lar-media/tv-ui/layout";
import { useSlowLoad } from "@lar-media/tv-ui/session-phase";
import { MUSIC_TV_THEME, TvThemeProvider } from "@lar-media/tv-ui/theme";
import { DarkTheme, Stack, ThemeProvider, useSegments } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { useEffect } from "react";
import { StyleSheet, View } from "react-native";

import { appEvents } from "@/lib/app-events";
import { TvMusicPlayerProvider } from "@/player/tv-player";
import { TvSessionProvider, useTvSession } from "@/session/tv-session";

void SplashScreen.preventAutoHideAsync();

/** Screens that take over at once, because tvOS refuses focus to content that arrives mid-transition. */
const REPLACES = { animation: "none" } as const;

function UnreachablePanel({
  description,
  onRetry,
  onDisconnect,
}: {
  readonly description: string | undefined;
  readonly onRetry: () => void;
  readonly onDisconnect: () => void;
}) {
  return (
    <TvScreen field="calm">
      <TvMessage
        title="Can’t reach your server"
        description={description}
        actions={[
          { label: "Try again", onPress: onRetry },
          { label: "Change server", onPress: onDisconnect },
        ]}
      />
    </TvScreen>
  );
}

function RootNavigator() {
  const { phase, settled, errorMessage, retryConnection, disconnect } = useTvSession();
  const waitingOnLaunch = settled === null && phase.kind === "loading";
  const slowLaunch = useSlowLoad(waitingOnLaunch);

  useEffect(() => {
    if (settled !== null || phase.kind === "unreachable" || slowLaunch) {
      void SplashScreen.hideAsync();
    }
  }, [settled, phase.kind, slowLaunch]);

  if (phase.kind === "unreachable" && settled === null) {
    return (
      <UnreachablePanel
        description={errorMessage ?? displayHost(phase.server.mediaUrl)}
        onRetry={retryConnection}
        onDisconnect={disconnect}
      />
    );
  }

  if (settled === null) {
    if (slowLaunch) {
      return (
        <UnreachablePanel
          description={
            errorMessage ??
            (phase.kind === "loading" ? displayHost(phase.server.mediaUrl) : undefined)
          }
          onRetry={retryConnection}
          onDisconnect={disconnect}
        />
      );
    }

    return (
      <TvScreen>
        <TvLoading label="Connecting" />
      </TvScreen>
    );
  }

  const stack = (
    <Stack
      screenOptions={{
        headerShown: false,
        animation: "fade",
        contentStyle: { backgroundColor: MUSIC_TV_THEME.bg },
      }}
    >
      <Stack.Protected guard={settled.kind === "disconnected"}>
        <Stack.Screen name="connect" options={REPLACES} />
      </Stack.Protected>
      <Stack.Protected guard={settled.kind === "signedOut"}>
        <Stack.Screen name="sign-in-code" options={REPLACES} />
      </Stack.Protected>
      <Stack.Protected guard={settled.kind === "picker"}>
        <Stack.Screen name="picker" options={REPLACES} />
      </Stack.Protected>
      <Stack.Protected guard={settled.kind === "ready"}>
        <Stack.Screen name="(tabs)" options={REPLACES} />
        <Stack.Screen name="detail/[kind]/[id]" />
        <Stack.Screen name="now-playing" />
        <Stack.Screen name="settings" />
      </Stack.Protected>
    </Stack>
  );

  return (
    <View style={styles.root}>
      {settled.kind === "ready" && phase.kind !== "disconnected" ? (
        <TvMusicPlayerProvider
          key={`${settled.server.mediaUrl}:${settled.user.userId}`}
          mediaUrl={settled.server.mediaUrl}
          userId={settled.user.userId}
        >
          {stack}
        </TvMusicPlayerProvider>
      ) : (
        stack
      )}

      {phase.kind === "unreachable" ? (
        <View style={styles.overlay} accessibilityViewIsModal>
          <UnreachablePanel
            description={errorMessage ?? displayHost(phase.server.mediaUrl)}
            onRetry={retryConnection}
            onDisconnect={disconnect}
          />
        </View>
      ) : null}
    </View>
  );
}

/** Names the route pattern on screen, such as `/detail/[kind]/[id]`, in error reports. */
function ErrorRoute() {
  useErrorRoute(appEvents, `/${useSegments().join("/")}`);

  return null;
}

/** Root layout for Lar Music on Apple TV. */
export default function RootLayout() {
  const fontsReady = useTvFonts();

  if (!fontsReady) return null;

  return (
    <TvThemeProvider theme={MUSIC_TV_THEME}>
      <ErrorRoute />
      <ThemeProvider value={DarkTheme}>
        <TvSessionProvider>
          <RootNavigator />
        </TvSessionProvider>
      </ThemeProvider>
    </TvThemeProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  overlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
});
