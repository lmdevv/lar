import { expoLocalLinks } from "@lar-media/mobile-core/expo-local-links";
import { displayHost } from "@lar-media/mobile-core/server";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { parseTvSetupParams } from "@lar-media/mobile-core/tv-setup-link";
import type { TvSetupLink } from "@lar-media/mobile-core/tv-setup-link";
import { usePhoneTvSetup } from "@lar-media/mobile-core/tv-setup-react";
import { usePlatform } from "@lar-media/sdk/react";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { Airplay, Check, Lock, Server, UserRound, WifiOff } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { useCallback, useContext, useEffect } from "react";
import type { ReactNode } from "react";
import { ActivityIndicator, Linking, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Icon } from "@/components/ui/icon";
import { ListRow } from "@/components/ui/list-row";
import { NavHeader } from "@/components/ui/nav-header";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { useConnection } from "@/session/connection";
import type { Me } from "@/session/me";
import { SessionPhaseContext } from "@/session/session-phase";

const TITLE = "Set Up Apple TV";

const leave = () => (router.canGoBack() ? router.back() : router.replace("/"));

function Ending(props: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly description: string;
  readonly actions: ReactNode;
}) {
  return (
    <Screen readable header={<NavHeader fallback="/" />}>
      <CalmState
        placement="top"
        icon={props.icon}
        title={props.title}
        description={props.description}
        actions={props.actions}
      />
    </Screen>
  );
}

function SetUpTvFlow({
  link,
  server,
  me,
}: {
  readonly link: TvSetupLink;
  readonly server: ServerConnection;
  readonly me: Me;
}) {
  const deviceCodes = usePlatform().core.auth.deviceCodes;

  const approve = useCallback(
    async (userCode: string) => {
      await deviceCodes.approve({ userCode, scopes: me.scopes });
    },
    [deviceCodes, me.scopes],
  );

  const { state, confirm, retry, cancel } = usePhoneTvSetup({
    links: expoLocalLinks,
    link,
    server,
    approve,
  });

  useEffect(() => {
    if (state.kind === "done") {
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    }
  }, [state.kind]);

  if (state.kind === "connecting") {
    return (
      <Screen readable header={<NavHeader title={TITLE} fallback="/" />}>
        <ActivityIndicator className="py-6" colorClassName="accent-text-muted" />
      </Screen>
    );
  }

  if (state.kind === "done") {
    return (
      <Ending
        icon={Check}
        title="Apple TV is ready"
        description={
          state.signedIn
            ? `${state.tvName} is connected and signed in.`
            : "Choose who’s watching on your TV."
        }
        actions={<Button label="Done" onPress={leave} />}
      />
    );
  }

  if (state.kind === "failed") {
    return (
      <Ending
        icon={state.canRetry ? WifiOff : Airplay}
        title={state.canRetry ? "Couldn’t reach Apple TV" : "Couldn’t set up Apple TV"}
        description={state.message}
        actions={
          state.canRetry ? (
            <>
              <Button label="Try Again" onPress={retry} />
              <Button
                label="Open Settings"
                variant="secondary"
                onPress={() => void Linking.openSettings()}
              />
            </>
          ) : (
            <Button label="Done" onPress={leave} />
          )
        }
      />
    );
  }

  const busy = state.kind === "sending";

  return (
    <Screen readable scroll header={<NavHeader title={TITLE} fallback="/" />}>
      <View className="h-12" />
      <View className="items-center gap-4">
        <Icon icon={Airplay} size="tile" />
        <Text variant="title" className="text-center" accessibilityRole="header">
          {state.tvName}
        </Text>
      </View>
      <View className="h-8" />
      <ListRow icon={UserRound} title="Account" detail={me.username} />
      <ListRow icon={Server} title="Server" detail={displayHost(server.mediaUrl)} />
      <View className="h-4" />
      <Button label="Set Up" icon={Check} busy={busy} disabled={busy} onPress={confirm} />
      <Button
        label="Cancel"
        variant="secondary"
        disabled={busy}
        onPress={() => {
          cancel();
          leave();
        }}
      />
    </Screen>
  );
}

/**
 * Sets up a new Apple TV over a one-time local encrypted link, opened either from Lar's QR scanner
 * or directly from the iOS Camera app (`movies://set-up-tv?...`).
 */
export default function SetUpTv() {
  const params = useLocalSearchParams<{
    hosts?: string | string[];
    port?: string | string[];
    key?: string | string[];
  }>();

  const link = parseTvSetupParams(params);
  const { connection } = useConnection();
  const phase = useContext(SessionPhaseContext);

  if (connection === null || phase?.kind !== "ready") {
    return (
      <Ending
        icon={Lock}
        title="Sign in first"
        description="Then scan the code on your Apple TV again."
        actions={<Button label="Done" onPress={leave} />}
      />
    );
  }

  if (!phase.me.scopes.includes("account")) {
    return (
      <Ending
        icon={Lock}
        title="Can’t approve devices"
        description="Sign in with your password to approve devices."
        actions={<Button label="Done" onPress={leave} />}
      />
    );
  }

  if (link === null) {
    return (
      <Ending
        icon={Airplay}
        title="Code not valid"
        description="Scan the code on your Apple TV again."
        actions={<Button label="Done" onPress={leave} />}
      />
    );
  }

  return <SetUpTvFlow link={link} server={connection} me={phase.me} />;
}
