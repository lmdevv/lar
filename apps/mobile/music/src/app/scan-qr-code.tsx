import { useQrScanner } from "@lar-media/mobile-core/scan-action";
import type { ScanSession } from "@lar-media/mobile-core/scan-action";
import { tvSetupRouteParams } from "@lar-media/mobile-core/tv-setup-link";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Camera } from "lucide-react-native";
import { use, useEffect } from "react";
import { ActivityIndicator, Linking, StyleSheet, View } from "react-native";

import { useLinkOpener } from "@/components/entry/entry-links";
import { Failure } from "@/components/settings/failure";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { can } from "@/lib/capabilities";
import { parseEntryLink } from "@/lib/entry-link";
import { useConnectionControls } from "@/session/connection";
import { SessionPhaseContext } from "@/session/session-phase";

const TITLE = "Scan QR code";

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
    onSetUpTv: (tv) => {
      router.replace({ pathname: "/set-up-tv", params: tvSetupRouteParams(tv) });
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
      <Page title={TITLE} bottom="plain">
        <EmptyState
          icon={Camera}
          title={"Camera access\nis off."}
          body="Allow the camera in Settings to scan a QR code."
          primary={<Button label="Open Settings" onPress={() => void Linking.openSettings()} />}
        />
      </Page>
    );
  }

  return (
    <Page title={TITLE} bottom="plain">
      <View
        className="mt-8 h-ios-300 items-center justify-center overflow-hidden rounded-mobile-card bg-surface"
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
        <View className="size-ios-224 justify-center rounded-mobile-card border-2 border-dark-text">
          {busy ? (
            <ActivityIndicator colorClassName="accent-dark-text" />
          ) : (
            <View className="h-px bg-accent" />
          )}
        </View>
      </View>
      <Failure message={message} />
    </Page>
  );
}
