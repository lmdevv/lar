import { savedAnswers } from "@lar-media/mobile-core/saved-answers";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { followServer, tellAdvice } from "@lar-media/mobile-core/server-release";
import type { Advice, ThisApp } from "@lar-media/mobile-core/server-release";
import { signInUrlFor } from "@lar-media/sdk/promise";
import { PlatformProvider } from "@lar-media/sdk/react";
import Constants from "expo-constants";
import { File, Paths } from "expo-file-system";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { Alert, AppState } from "react-native";

import { appKeychains } from "@/lib/keychains";
import { SAVED_QUERIES, chooseSaved } from "@/lib/saved-queries";
import { DEVICE_FAMILY } from "@/lib/this-device";
import { phone } from "@/upload/uploads";

const THIS_APP: ThisApp = {
  version: Constants.expoConfig?.version,
  device: DEVICE_FAMILY,
};

const alert = ({ title, line }: Advice): void => {
  Alert.alert(title, line);
};

/**
 * Follows the server's release while the connection lasts, reading it now and on every return to
 * the foreground, and alerts once for each pair of releases that don't work together.
 */
const useServerRelease = (mediaUrl: string): void => {
  useEffect(() => {
    const followed = followServer(mediaUrl, THIS_APP);
    const stopTelling = tellAdvice(appKeychains().own, alert);

    void followed.refresh();

    const foreground = AppState.addEventListener("change", (state) => {
      if (state === "active") void followed.refresh();
    });

    return () => {
      foreground.remove();
      stopTelling();
      followed.stop();
    };
  }, [mediaUrl]);
};

/**
 * The platform client for `connection`, provided to everything below. Its session lives in this
 * app's own keychain group (D48), where the photo sender keeps and renews it, and every sign-in
 * goes through the media server's sign-in boundary. It saves who is signed in and their newest
 * photos for the next launch to open on at once, and follows the server's release, so the app says
 * which side to update when the two disagree.
 */
export function SdkProvider({
  connection,
  children,
}: {
  readonly connection: ServerConnection;
  readonly children: ReactNode;
}) {
  useServerRelease(connection.mediaUrl);

  // Held for the provider's life, which its `key` ties to the server and attempt: a new object
  // opens a new client. None when another person took the phone in another Lar app since this app
  // last signed in (`savedAnswers`).
  const [saved] = useState(() =>
    savedAnswers({
      cacheFile: (name) => new File(Paths.cache, name),
      convexUrl: connection.convexUrl,
      release: THIS_APP.version ?? "unknown",
      queries: SAVED_QUERIES,
      choose: chooseSaved,
      here: { ...appKeychains(), server: connection.mediaUrl },
    }),
  );

  const [sessions] = useState(() => phone.sessionsOf(connection));

  return (
    <PlatformProvider
      url={connection.convexUrl}
      signInUrl={signInUrlFor(connection.mediaUrl)}
      storage={sessions}
      saved={saved}
    >
      {children}
    </PlatformProvider>
  );
}
