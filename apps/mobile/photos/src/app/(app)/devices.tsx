import { describeFailure } from "@lar-media/mobile-core/failure";
import { useAllPages } from "@lar-media/mobile-core/pages";
import { usePlatform } from "@lar-media/sdk/react";
import { MonitorSmartphone, Smartphone } from "lucide-react-native";
import { ActivityIndicator, Alert, View } from "react-native";

import { QueryFailure } from "@/components/app/query-failure";
import { Button } from "@/components/ui/button";
import { Row } from "@/components/ui/row";
import { Screen } from "@/components/ui/screen";
import { listedSessions, sessionLine, sessionName } from "@/lib/sessions";
import type { Session } from "@/lib/sessions";
import { DEVICE_FAMILY } from "@/lib/this-device";

const spinner = <ActivityIndicator className="py-6" colorClassName="accent-text-muted" />;

/** The person's signed-in browsers, apps, and devices; pressing any but this one signs it out. */
function DeviceList() {
  const { sessions } = usePlatform().core.auth;
  const listed = useAllPages(sessions.list, (paginationOpts) => ({ paginationOpts }));

  if (listed.status === "loading") return spinner;

  if (listed.status === "failed") {
    return (
      <QueryFailure
        title="Couldn’t load your devices"
        error={listed.failure}
        retry={listed.retry}
      />
    );
  }

  const end = (session: Session) => {
    Alert.alert(`Sign out ${sessionName(session)}?`, "It will need to sign in again.", [
      { text: "Cancel", style: "cancel" },
      {
        text: "Sign out",
        style: "destructive",
        onPress: () => {
          sessions.end({ sessionId: session.sessionId }).catch((cause: unknown) => {
            Alert.alert("Couldn’t sign it out", describeFailure(cause));
          });
        },
      },
    ]);
  };

  return (
    <View>
      {listedSessions(listed.rows).map((session) => (
        <Row
          key={session.sessionId}
          icon={session.current ? Smartphone : MonitorSmartphone}
          title={sessionName(session)}
          detail={sessionLine(session, DEVICE_FAMILY)}
          {...(session.current
            ? {}
            : { onPress: () => end(session), accessibilityHint: "Signs it out" })}
        />
      ))}
      {listed.next.kind === "failed" ? (
        <Button label="Try again" variant="secondary" onPress={listed.next.retry} />
      ) : null}
      {listed.next.kind === "loading" || listed.next.kind === "more" ? spinner : null}
    </View>
  );
}

export default function Devices() {
  return (
    <Screen>
      <DeviceList />
    </Screen>
  );
}
