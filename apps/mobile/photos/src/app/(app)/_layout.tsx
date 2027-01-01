import { Stack } from "expo-router";
import { use } from "react";

import { AppFailure } from "@/components/app/app-failure";
import { useHeaderOptions } from "@/lib/header";
import { PhotoListsProvider } from "@/library/lists";
import { ServerPictures } from "@/library/server-pictures";
import { OutgoingProvider } from "@/outgoing/outgoing";
import { useMe } from "@/session/session-phase";
import { UploadsFollowed } from "@/upload/upload-sign";
import { IsPhotoOpenContext } from "@/viewer/open-photo";
import { ViewerProvider } from "@/viewer/viewer-provider";

/** A link that opens a page over the tabs at launch, such as the account, keeps the tabs under it. */
export const unstable_settings = { anchor: "(tabs)" };

/**
 * The screens over the tabs. Each is a page of its own, also one that a link opens over the sheet
 * with a photo's details, and would be a sheet then if it did not say so. Those details are there
 * only while their photo is open, whatever closes it.
 */
function AppScreens() {
  const header = useHeaderOptions();
  const isPhotoOpen = use(IsPhotoOpenContext);

  return (
    <Stack screenOptions={{ ...header, presentation: "card" }}>
      <Stack.Screen name="(tabs)" options={{ headerShown: false, title: "Photos" }} />
      <Stack.Protected guard={isPhotoOpen}>
        <Stack.Screen
          name="photo-details"
          options={{
            presentation: "formSheet",
            headerShown: false,
            sheetAllowedDetents: [0.5, 1],
            sheetGrabberVisible: true,
          }}
        />
      </Stack.Protected>
      <Stack.Screen name="your-account" options={{ title: "Account" }} />
      <Stack.Screen name="photo-uploads" options={{ title: "Uploads" }} />
      <Stack.Screen name="devices" options={{ title: "Devices" }} />
      <Stack.Screen name="add-device" options={{ title: "Add a device" }} />
      <Stack.Screen name="approve-device/index" options={{ title: "Approve a device" }} />
      <Stack.Screen name="approve-device/[userCode]" options={{ title: "Approve sign-in" }} />
    </Stack>
  );
}

export default function AppLayout() {
  const { sessionId } = useMe();

  return (
    <PhotoListsProvider key={sessionId}>
      <ServerPictures>
        <OutgoingProvider>
          <ViewerProvider>
            <AppScreens />
            <UploadsFollowed />
          </ViewerProvider>
        </OutgoingProvider>
      </ServerPictures>
    </PhotoListsProvider>
  );
}

export { AppFailure as ErrorBoundary };
