import { describeFailure, isFailure } from "@lar-media/mobile-core/failure";
import { formatUserCode } from "@lar-media/mobile-core/scanned-code";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { Check, CircleAlert, Clock, MonitorSmartphone, SearchX, X } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";

import { QueryFailure } from "@/components/app/query-failure";
import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Failure } from "@/components/ui/failure";
import { Screen } from "@/components/ui/screen";
import { nameOf } from "@/lib/me";
import { useMe } from "@/session/session-phase";

/** The device waiting on a code, by the name it gave. */
interface WaitingDevice {
  readonly userCode: string;
  readonly name: string;
}

const enterAgain = () => (router.canGoBack() ? router.back() : router.replace("/approve-device"));

const enterAnother = <Button label="Enter another code" onPress={enterAgain} />;

const notFound = (
  <CalmState
    icon={SearchX}
    title="Code not found"
    body="Check the code on your other device."
    actions={enterAnother}
  />
);

/** Signs `device` in with this session's own scopes, or refuses it. */
function Decide({
  device,
  onDeciding,
}: {
  readonly device: WaitingDevice;
  /** Runs with the device as a decision starts, and with null when it fails. */
  readonly onDeciding: (device: WaitingDevice | null) => void;
}) {
  const me = useMe();
  const { deviceCodes } = usePlatform().core.auth;
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [decided, setDecided] = useState<"approve" | "deny" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const decide = async (decision: "approve" | "deny") => {
    setBusy(decision);
    setFailure(null);
    onDeciding(device);

    try {
      if (decision === "approve") {
        await deviceCodes.approve({ userCode: device.userCode, scopes: me.scopes });
      } else {
        await deviceCodes.deny({ userCode: device.userCode });
      }

      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      setDecided(decision);
    } catch (cause) {
      setFailure(
        isFailure(cause, "Expired")
          ? "That code has expired. Ask your device for a new one."
          : describeFailure(cause),
      );
      onDeciding(null);
    } finally {
      setBusy(null);
    }
  };

  if (decided !== null) {
    return (
      <CalmState
        icon={decided === "approve" ? Check : X}
        title={decided === "approve" ? `${device.name} is signed in` : "Sign-in denied"}
        actions={<Button label="Done" onPress={() => router.dismissTo("/your-account")} />}
      />
    );
  }

  return (
    <View className="gap-4">
      <CalmState
        icon={MonitorSmartphone}
        title={device.name}
        body={`Sign it in as ${nameOf(me)}?\nCode ${device.userCode}`}
        actions={
          <>
            <Button
              label="Approve"
              pending={busy === "approve" ? "Approving…" : null}
              disabled={busy === "deny"}
              onPress={() => void decide("approve")}
            />
            <Button
              label="Deny"
              variant="secondary"
              pending={busy === "deny" ? "Denying…" : null}
              disabled={busy === "approve"}
              onPress={() => void decide("deny")}
            />
          </>
        }
      />
      <Failure message={failure} />
    </View>
  );
}

function Approval({ userCode }: { readonly userCode: string }) {
  const { deviceCodes } = usePlatform().core.auth;
  const lookup = usePlatformQuery(deviceCodes.lookup, { userCode });
  // Deciding spends the code, so its device stays on show while the core reports it used.
  const [deciding, setDeciding] = useState<WaitingDevice | null>(null);

  if (deciding === null && lookup.status === "loading") return null;

  if (deciding === null && lookup.status === "error") {
    return isFailure(lookup.error, "NotFound") ? (
      notFound
    ) : (
      <QueryFailure title="Couldn’t check the code" {...lookup} />
    );
  }

  const pending =
    lookup.status === "success" && lookup.data.state === "pending"
      ? { userCode, name: lookup.data.clientName }
      : null;

  const device = deciding ?? pending;

  if (device !== null) return <Decide device={device} onDeciding={setDeciding} />;

  const expired = lookup.status === "success" && lookup.data.state === "expired";

  return (
    <CalmState
      icon={expired ? Clock : CircleAlert}
      title={expired ? "This code has expired" : "This code was used"}
      body="Ask your other device for a new one."
      actions={enterAnother}
    />
  );
}

/** Approve sign-in: the device a code belongs to, or why the code can't be approved. */
export default function ApproveSignIn() {
  const params = useLocalSearchParams<{ userCode: string }>();
  const userCode = formatUserCode(params.userCode);

  return <Screen>{userCode === null ? notFound : <Approval userCode={userCode} />}</Screen>;
}
