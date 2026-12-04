import { sessionKeyFor } from "@lar-media/mobile-core/records";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { followServer } from "@lar-media/mobile-core/server-release";
import type { ThisApp } from "@lar-media/mobile-core/server-release";
import { signInUrlFor } from "@lar-media/sdk/promise";
import { PlatformProvider } from "@lar-media/sdk/react";
import Constants from "expo-constants";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { AppState, Platform } from "react-native";

import { appKeychains } from "@/lib/keychains";
import { TitleHandoffProvider } from "@/lib/title-press";

import { savedHome } from "./saved-home";

const THIS_APP: ThisApp = {
  version: Constants.expoConfig?.version,
  device: Platform.OS === "ios" && Platform.isPad ? "iPad" : "iPhone",
};

const useServerRelease = (mediaUrl: string): void => {
  useEffect(() => {
    const followed = followServer(mediaUrl, THIS_APP);

    void followed.refresh();

    const foreground = AppState.addEventListener("change", (state) => {
      if (state === "active") void followed.refresh();
    });

    return () => {
      foreground.remove();
      followed.stop();
    };
  }, [mediaUrl]);
};

/**
 * The platform client for `connection`, provided to everything below. Its session lives in this
 * app's own keychain group (D48), and every sign-in goes through the media server's sign-in boundary.
 * It saves Home's answers for the next launch to show at once, and holds the cards pressed titles
 * hand their pages. It also follows the server's release, so an answer this app can't read asks to
 * update it.
 */
export function SdkProvider({
  connection,
  children,
}: {
  readonly connection: ServerConnection;
  readonly children: ReactNode;
}) {
  useServerRelease(connection.mediaUrl);

  // Held for the provider's life, which its `key` ties to the server: a new object opens a new client.
  const [saved] = useState(() => savedHome(connection, THIS_APP.version ?? "unknown"));

  return (
    <PlatformProvider
      url={connection.convexUrl}
      signInUrl={signInUrlFor(connection.mediaUrl)}
      storage={appKeychains().sessions}
      storageKey={sessionKeyFor(connection.mediaUrl)}
      saved={saved}
    >
      <TitleHandoffProvider>{children}</TitleHandoffProvider>
    </PlatformProvider>
  );
}
