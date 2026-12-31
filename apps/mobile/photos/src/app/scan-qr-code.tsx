import { useQrScanner } from "@lar-media/mobile-core/scan-action";
import type { ScanSession } from "@lar-media/mobile-core/scan-action";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { router, Stack } from "expo-router";
import { CameraOff } from "lucide-react-native";
import { use, useEffect } from "react";
import { ActivityIndicator, Linking, StyleSheet, View } from "react-native";

import { useLinkOpener } from "@/components/entry/entry-links";
import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { parseEntryLink } from "@/lib/entry-link";
import { can } from "@/lib/me";
import { useThemeColor } from "@/lib/theme-color";
import { useConnectionControls } from "@/session/connection";
import { SessionPhaseContext } from "@/session/session-phase";

/** Who is signed in, from the phase on show: none on Welcome and Sign in. */
const useScanSession = (): ScanSession => {
  const phase = use(SessionPhaseContext);

  if (phase?.kind !== "ready") return "signedOut";

  return can(phase.me, "devices") ? "approves" : "cannotApprove";
};

const leave = () => (router.canGoBack() ? router.back() : router.replace("/"));

/**
 * Scan QR code: one scanner for every code Lar shows. An invite or reset link opens the way its
 * link does, a device's code opens its approval, and a server's address connects.
 */
export default function ScanQrCode() {
  const [permission, requestPermission] = useCameraPermissions();
  const { connection } = useConnectionControls();
  const session = useScanSession();
  const opener = useLinkOpener();
  const overCamera = useThemeColor("--color-over-camera");

  useEffect(() => {
    if (permission !== null && !permission.granted && permission.canAskAgain) {
      void requestPermission();
    }
  }, [permission, requestPermission]);

  const { busy, message, onScan } = useQrScanner({
    parseInvite: parseEntryLink,
    server: connection?.mediaUrl ?? null,
    session,
    onAccepted: () => {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    },
    onApprove: (userCode) => {
      leave();
      router.push({ pathname: "/approve-device/[userCode]", params: { userCode } });
    },
    onOpenInvite: (link) => opener.link(link),
    onConnect: (server) => opener.server(server),
    onLeave: leave,
  });

  if (permission !== null && !permission.granted && !permission.canAskAgain) {
    return (
      <Screen>
        <CalmState
          icon={CameraOff}
          title="Camera access is off"
          body="Allow the camera in Settings to scan a QR code."
          actions={<Button label="Open Settings" onPress={() => void Linking.openSettings()} />}
        />
      </Screen>
    );
  }

  return (
    <View className="flex-1 items-center justify-center bg-black">
      <Stack.Screen
        options={{
          headerTintColor: overCamera,
          headerTitleStyle: { fontFamily: "InterTight-SemiBold", color: overCamera },
        }}
      />
      {permission?.granted === true ? (
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
          onBarcodeScanned={({ data }) => void onScan(data)}
        />
      ) : null}
      <View
        accessible
        accessibilityLabel="Camera. Point it at a Lar QR code."
        className="size-64 items-center justify-center rounded-control border-2 border-over-camera"
      >
        {busy ? <ActivityIndicator colorClassName="accent-over-camera" /> : null}
      </View>
      {message === null ? null : (
        <View className="mx-5 mt-6 rounded-control bg-black/70 px-4 py-3">
          <Text tone="overCamera" className="text-center" accessibilityLiveRegion="polite">
            {message}
          </Text>
        </View>
      )}
    </View>
  );
}
