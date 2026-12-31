import { Stack } from "expo-router";

import { AppFailure } from "@/components/app/app-failure";
import { useHeaderOptions } from "@/lib/header";
import { PhotoListsProvider } from "@/library/lists";
import { ServerPictures } from "@/library/server-pictures";
import { useMe } from "@/session/session-phase";

/** A link that opens a page over the tabs at launch, such as the account, keeps the tabs under it. */
export const unstable_settings = { anchor: "(tabs)" };

export default function AppLayout() {
  const header = useHeaderOptions();
  const { sessionId } = useMe();

  return (
    <PhotoListsProvider key={sessionId}>
      <ServerPictures>
        <Stack screenOptions={header}>
          <Stack.Screen name="(tabs)" options={{ headerShown: false, title: "Photos" }} />
          <Stack.Screen name="your-account" options={{ title: "Account" }} />
          <Stack.Screen name="devices" options={{ title: "Devices" }} />
          <Stack.Screen name="add-device" options={{ title: "Add a device" }} />
          <Stack.Screen name="approve-device/index" options={{ title: "Approve a device" }} />
          <Stack.Screen name="approve-device/[userCode]" options={{ title: "Approve sign-in" }} />
        </Stack>
      </ServerPictures>
    </PhotoListsProvider>
  );
}

export { AppFailure as ErrorBoundary };
