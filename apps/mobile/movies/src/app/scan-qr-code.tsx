import { useQrScanner } from "@lar-media/mobile-core/scan-action";
import type { ScanSession } from "@lar-media/mobile-core/scan-action";
import { tvSetupRouteParams } from "@lar-media/mobile-core/tv-setup-link";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Camera } from "lucide-react-native";
import { useContext, useEffect } from "react";
import { ActivityIndicator, Linking, StyleSheet, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { NavHeader } from "@/components/ui/nav-header";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { parseInviteLink } from "@/lib/invite-link";
import { useConnection } from "@/session/connection";
import { useLinkOpener } from "@/session/link-opener";
import { SessionPhaseContext } from "@/session/session-phase";

/** Who is signed in, from the phase on show: none on the welcome screens. */
const useScanSession = (): ScanSession => {
  const phase = useContext(SessionPhaseContext);

  if (phase?.kind !== "ready" && phase?.kind !== "setup") return "signedOut";

  return phase.me.scopes.includes("account") ? "approves" : "cannotApprove";
};

const leave = () => (router.canGoBack() ? router.back() : router.replace("/"));

/**
 * Scan QR Code (H24): one scanner for every code Lar shows. An invite opens the way its link
 * does, a device's code opens its approval, and a server's address connects.
 */
export default function ScanQrCode() {
  const [permission, requestPermission] = useCameraPermissions();
  const { connection } = useConnection();
  const session = useScanSession();
  const opener = useLinkOpener();

  useEffect(() => {
    if (permission !== null && !permission.granted && permission.canAskAgain) {
      void requestPermission();
    }
  }, [permission, requestPermission]);

  const { busy, message, onScan } = useQrScanner({
    parseInvite: parseInviteLink,
    server: connection?.mediaUrl ?? null,
    session,
    onAccepted: () => {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    },
    onSetUpTv: (tv) => {
      router.replace({ pathname: "/set-up-tv", params: tvSetupRouteParams(tv) });
    },
    onApprove: (userCode) => {
      router.replace({ pathname: "/approve-device/[userCode]", params: { userCode } });
    },
    onOpenInvite: (invite) => opener.invite(invite),
    onConnect: (server) => opener.server(server),
    onLeave: leave,
  });

  const header = <NavHeader title="Scan QR Code" />;

  if (permission !== null && !permission.granted && !permission.canAskAgain) {
    return (
      <Screen readable header={header}>
        <CalmState
          placement="top"
          icon={Camera}
          title="Camera access is off"
          description="Allow the camera in Settings to scan a QR code."
          actions={<Button label="Open Settings" onPress={() => void Linking.openSettings()} />}
        />
      </Screen>
    );
  }

  return (
    <Screen readable scroll header={header}>
      <View className="h-12" />
      <View
        className="h-75 items-center justify-center overflow-hidden rounded-card bg-surface"
        accessible
        accessibilityLabel="Camera viewfinder. Point it at a Lar QR code."
      >
        {permission?.granted === true ? (
          <CameraView
            style={StyleSheet.absoluteFill}
            facing="back"
            barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
            onBarcodeScanned={({ data }) => void onScan(data)}
          />
        ) : null}
        <View className="size-55 justify-center rounded-card border-2 border-dark-text">
          {busy ? (
            <ActivityIndicator colorClassName="accent-dark-text" />
          ) : (
            <View className="h-px bg-accent" />
          )}
        </View>
      </View>
      {message === null ? null : (
        <Text variant="meta" tone="danger" accessibilityLiveRegion="polite">
          {message}
        </Text>
      )}
    </Screen>
  );
}
