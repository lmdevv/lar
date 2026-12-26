import { describeFailure, isFailure } from "@lar-media/mobile-core/failure";
import { formatUserCode } from "@lar-media/mobile-core/scanned-code";
import { usePlatform } from "@lar-media/sdk/react";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { Check, Clock, Lock, MonitorSmartphone, Users, X } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";

import { RequireAccess } from "@/components/settings/access";
import { Failure } from "@/components/settings/failure";
import { Headline } from "@/components/settings/headline";
import { NavGlyph } from "@/components/settings/nav-glyph";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { Row } from "@/components/ui/row";
import { nameOf } from "@lar-media/music-core/models";
import type { Me } from "@lar-media/music-core/models";
import { useQueryState } from "@/lib/platform";

const TITLE = "Approve sign-in";

/** The device waiting on a code: the code, and the name `core.auth.deviceCodes.lookup` shows. */
interface WaitingDevice {
  readonly userCode: string;
  readonly clientName: string;
}

const enterAgain = () => (router.canGoBack() ? router.back() : router.replace("/approve-device"));

const done = () => router.dismissTo("/settings");

const glyph = <NavGlyph icon={MonitorSmartphone} />;

function Ending(props: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly body: string;
  readonly action: string;
  readonly onAction: () => void;
}) {
  return (
    <Page title={TITLE} bottom="plain" trailing={glyph}>
      <EmptyState
        icon={props.icon}
        title={props.title}
        body={props.body}
        primary={<Button label={props.action} onPress={props.onAction} />}
      />
    </Page>
  );
}

function Decide({
  me,
  device,
  onDeciding,
  onDecided,
}: {
  readonly me: Me;
  readonly device: WaitingDevice;
  readonly onDeciding: (deciding: boolean) => void;
  readonly onDecided: (decision: "approved" | "denied") => void;
}) {
  const deviceCodes = usePlatform().core.auth.deviceCodes;
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const decide = async (decision: "approve" | "deny") => {
    setBusy(decision);
    setFailure(null);
    onDeciding(true);

    try {
      if (decision === "approve") {
        await deviceCodes.approve({ userCode: device.userCode, scopes: me.scopes });
      } else {
        await deviceCodes.deny({ userCode: device.userCode });
      }

      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      onDecided(decision === "approve" ? "approved" : "denied");
    } catch (cause) {
      setFailure(
        isFailure(cause, "Expired")
          ? "That code has expired. Ask your device for a new one."
          : describeFailure(cause),
      );
      setBusy(null);
      onDeciding(false);
    }
  };

  return (
    <Page title={TITLE} bottom="plain" trailing={glyph}>
      <Headline top="loose">{device.clientName}</Headline>
      <Row
        leading={{ kind: "icon", icon: Users, tone: "muted" }}
        title={nameOf(me)}
        subtitle={`${me.username} · Code ${device.userCode}`}
      />
      <Failure message={failure} />
      <View className="pt-6">
        <Button
          label="Approve"
          icon={Check}
          pendingLabel="Approving…"
          pending={busy === "approve"}
          disabled={busy !== null}
          onPress={() => void decide("approve")}
        />
      </View>
      <View className="pt-3">
        <Button
          label="Deny"
          variant="secondary"
          pendingLabel="Denying…"
          pending={busy === "deny"}
          disabled={busy !== null}
          onPress={() => void decide("deny")}
        />
      </View>
    </Page>
  );
}

/**
 * Approve sign-in: the device a code belongs to, approved with this session's scopes or denied,
 * and why a code can't be approved: not found, expired, or used.
 */
function ApproveSignIn({ me }: { readonly me: Me }) {
  const params = useLocalSearchParams<{ userCode: string }>();
  const userCode = formatUserCode(params.userCode);
  const deviceCodes = usePlatform().core.auth.deviceCodes;
  const lookup = useQueryState(deviceCodes.lookup, userCode === null ? "skip" : { userCode });
  const [deciding, setDeciding] = useState<WaitingDevice | null>(null);

  const [decided, setDecided] = useState<{
    readonly decision: "approved" | "denied";
    readonly name: string;
  } | null>(null);

  if (decided !== null) {
    return decided.decision === "approved" ? (
      <Ending
        icon={Check}
        title={"Device\napproved."}
        body={`${decided.name} is signed in.`}
        action="Done"
        onAction={done}
      />
    ) : (
      <Ending
        icon={X}
        title={"Sign-in\ndenied."}
        body={`${decided.name} can’t sign in with this code.`}
        action="Done"
        onAction={done}
      />
    );
  }

  const decide = (device: WaitingDevice) => (
    <Decide
      me={me}
      device={device}
      onDeciding={(on) => setDeciding(on ? device : null)}
      onDecided={(decision) => setDecided({ decision, name: device.clientName })}
    />
  );

  if (deciding !== null) return decide(deciding);

  const notFound = (
    <Ending
      icon={Lock}
      title={"Code not\nfound."}
      body="Check the code on your other device."
      action="Enter code again"
      onAction={enterAgain}
    />
  );

  if (userCode === null) return notFound;

  if (lookup.status === "loading") {
    return (
      <Page title={TITLE} bottom="plain" trailing={glyph}>
        {null}
      </Page>
    );
  }

  if (lookup.status === "error") {
    if (isFailure(lookup.error, "NotFound")) return notFound;

    return (
      <Ending
        icon={Lock}
        title={"Couldn’t check\nthe code."}
        body={describeFailure(lookup.error)}
        action="Try again"
        onAction={lookup.retry}
      />
    );
  }

  const device = lookup.data;

  if (device.state === "expired") {
    return (
      <Ending
        icon={Clock}
        title={"This code\nhas expired."}
        body="Ask your other device for a new code."
        action="Enter code again"
        onAction={enterAgain}
      />
    );
  }

  if (device.state !== "pending") {
    return (
      <Ending
        icon={Lock}
        title={"This code\nwas used."}
        body="Each code works once. Ask your other device for a new one."
        action="Enter code again"
        onAction={enterAgain}
      />
    );
  }

  return decide({ userCode, clientName: device.clientName });
}

export default function Screen() {
  return (
    <RequireAccess capability="devices" title={TITLE}>
      {(me) => <ApproveSignIn me={me} />}
    </RequireAccess>
  );
}

export { RouteFailure as ErrorBoundary } from "@/components/settings/route-failure";
