import { readScannedCode } from "@lar-media/mobile-core/scanned-code";
import { CameraView, useCameraPermissions } from "expo-camera";
import * as Haptics from "expo-haptics";
import { router } from "expo-router";
import { Camera } from "lucide-react-native";
import { use, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Linking, StyleSheet, View } from "react-native";

import { useLinkOpener } from "@/components/entry/entry-links";
import { Failure } from "@/components/settings/failure";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { can } from "@/lib/capabilities";
import { parseEntryLink } from "@/lib/entry-link";
import { scanAction } from "@/lib/scan-action";
import type { ScanSession } from "@/lib/scan-action";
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
 * link does, a device's code opens its approval, and a server's address connects. The camera
 * reports a code many times a second, so a code is read once until another one comes into view,
 * or until connecting for it failed, so it tries again. Closing the scanner while it connects
 * drops the result.
 */
export default function ScanQrCode() {
  const [permission, requestPermission] = useCameraPermissions();
  const { connection } = useConnectionControls();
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

    const action = scanAction(readScannedCode(data, parseEntryLink), {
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
      leave();
      router.push({
        pathname: "/approve-device/[userCode]",
        params: { userCode: action.userCode },
      });

      return;
    }

    opening.current = true;
    setBusy(true);

    const result =
      action.kind === "openLink"
        ? await opener.link(action.link)
        : await opener.server(action.server);

    opening.current = false;

    if (!open.current) return;

    setBusy(false);

    if (result.kind === "failed") {
      last.current = null;
      setMessage(result.message);
    }

    if (result.kind !== "ready") return;

    // Connecting replaces every screen, the scanner's too, so only a link for this server leaves.
    if (!result.connects) leave();

    result.apply();
  };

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
