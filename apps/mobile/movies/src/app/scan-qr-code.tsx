import { readScannedCode } from "@lar-media/mobile-core/scanned-code";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Camera } from "lucide-react-native";
import { useContext, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, StyleSheet, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { NavHeader } from "@/components/ui/nav-header";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { parseInviteLink } from "@/lib/invite-link";
import { useConnection } from "@/session/connection";
import { useLinkOpener } from "@/session/link-opener";
import { scanAction } from "@/session/scan-action";
import type { ScanSession } from "@/session/scan-action";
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
 * does, a device's code opens its approval, and a server's address connects. The camera reports
 * a code many times a second, so a code is read once until another one comes into view, or until
 * connecting for it failed, so it tries again. Closing the scanner while it connects drops the
 * result.
 */
export default function ScanQrCode() {
  const [permission, requestPermission] = useCameraPermissions();
  const { connection } = useConnection();
  const session = useScanSession();
  const opener = useLinkOpener();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const last = useRef<string | null>(null);
  const opening = useRef(false);
  const open = useRef(true);

  useEffect(() => {
    open.current = true;

    return () => {
      open.current = false;
    };
  }, []);

  useEffect(() => {
    if (permission !== null && !permission.granted && permission.canAskAgain) {
      void requestPermission();
    }
  }, [permission, requestPermission]);

  const onScan = async (data: string) => {
    if (opening.current || data === last.current) return;
    last.current = data;

    const action = scanAction(readScannedCode(data, parseInviteLink), {
      server: connection?.mediaUrl ?? null,
      session,
    });

    if (action.kind === "say") {
      setMessage(action.message);

      return;
    }

    setMessage(null);
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);

    if (action.kind === "approve") {
      router.replace({
        pathname: "/approve-device/[userCode]",
        params: { userCode: action.userCode },
      });

      return;
    }

    opening.current = true;
    setBusy(true);

    const result =
      action.kind === "openInvite"
        ? await opener.invite(action.invite)
        : await opener.server(action.server);

    opening.current = false;

    if (!open.current) return;

    setBusy(false);

    if (result.kind === "failed") {
      last.current = null;
      setMessage(result.message);
    }

    if (result.kind !== "ready") return;

    leave();
    result.apply();
  };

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
