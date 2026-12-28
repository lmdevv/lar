import { expoLocalLinks } from "@lar-media/mobile-core/expo-local-links";
import { displayHost } from "@lar-media/mobile-core/server";
import type { ServerConnection } from "@lar-media/mobile-core/server";
import { parseTvSetupParams } from "@lar-media/mobile-core/tv-setup-link";
import type { TvSetupLink } from "@lar-media/mobile-core/tv-setup-link";
import { usePhoneTvSetup } from "@lar-media/mobile-core/tv-setup-react";
import { nameOf } from "@lar-media/music-core/models";
import type { Me } from "@lar-media/music-core/models";
import { usePlatform } from "@lar-media/sdk/react";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { Check, Lock, MonitorSmartphone, Server, Users, WifiOff } from "lucide-react-native";
import type { LucideIcon } from "lucide-react-native";
import { use, useCallback, useEffect } from "react";
import type { ReactNode } from "react";
import { ActivityIndicator, Linking, View } from "react-native";

import { Headline } from "@/components/settings/headline";
import { NavGlyph } from "@/components/settings/nav-glyph";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { Row } from "@/components/ui/row";
import { can } from "@/lib/capabilities";
import { useConnectionControls } from "@/session/connection";
import { SessionPhaseContext } from "@/session/session-phase";

const TITLE = "Set up Apple TV";

const leave = () => (router.canGoBack() ? router.back() : router.replace("/"));

const glyph = <NavGlyph icon={MonitorSmartphone} />;

function Ending(props: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly body: string;
  readonly primary: ReactNode;
  readonly secondary?: ReactNode;
}) {
  return (
    <Page title={TITLE} bottom="plain" trailing={glyph}>
      <EmptyState
        icon={props.icon}
        title={props.title}
        body={props.body}
        primary={props.primary}
        secondary={props.secondary}
      />
    </Page>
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
      <Page title={TITLE} bottom="plain" trailing={glyph}>
        <View className="items-center py-6">
          <ActivityIndicator colorClassName="accent-text-muted" />
        </View>
      </Page>
    );
  }

  if (state.kind === "done") {
    return (
      <Ending
        icon={Check}
        title="Apple TV is ready"
        body={
          state.signedIn
            ? `${state.tvName} is connected and signed in.`
            : "Choose who’s listening on your TV."
        }
        primary={<Button label="Done" onPress={leave} />}
      />
    );
  }

  if (state.kind === "failed") {
    return (
      <Ending
        icon={state.canRetry ? WifiOff : MonitorSmartphone}
        title={state.canRetry ? "Couldn’t reach\nApple TV." : "Couldn’t set up\nApple TV."}
        body={state.message}
        primary={
          state.canRetry ? (
            <Button label="Try again" onPress={retry} />
          ) : (
            <Button label="Done" onPress={leave} />
          )
        }
        secondary={
          state.canRetry ? (
            <Button
              label="Open Settings"
              variant="secondary"
              onPress={() => void Linking.openSettings()}
            />
          ) : undefined
        }
      />
    );
  }

  const busy = state.kind === "sending";

  return (
    <Page title={TITLE} bottom="plain" trailing={glyph}>
      <Headline top="loose">{state.tvName}</Headline>
      <Row
        leading={{ kind: "icon", icon: Users, tone: "muted" }}
        title={nameOf(me)}
        subtitle={me.username}
      />
      <Row
        leading={{ kind: "icon", icon: Server, tone: "muted" }}
        title="Server"
        subtitle={displayHost(server.mediaUrl)}
      />
      <View className="pt-6">
        <Button
          label="Set up"
          icon={Check}
          pendingLabel="Setting up…"
          pending={busy}
          disabled={busy}
          onPress={confirm}
        />
      </View>
      <View className="pt-3">
        <Button
          label="Cancel"
          variant="secondary"
          disabled={busy}
          onPress={() => {
            cancel();
            leave();
          }}
        />
      </View>
    </Page>
  );
}

/**
 * Sets up a new Apple TV over a one-time local encrypted link, opened either from Lar's QR scanner
 * or directly from the iOS Camera app (`music://set-up-tv?...`).
 */
export default function SetUpTv() {
  const params = useLocalSearchParams<{
    hosts?: string | string[];
    port?: string | string[];
    key?: string | string[];
  }>();

  const link = parseTvSetupParams(params);
  const { connection } = useConnectionControls();
  const phase = use(SessionPhaseContext);

  if (connection === null || phase?.kind !== "ready") {
    return (
      <Ending
        icon={Lock}
        title="Sign in first"
        body="Then scan the code on your Apple TV again."
        primary={<Button label="Done" onPress={leave} />}
      />
    );
  }

  if (!can(phase.me, "devices")) {
    return (
      <Ending
        icon={Lock}
        title="Can’t approve devices"
        body="Sign in with your password to approve devices."
        primary={<Button label="Done" onPress={leave} />}
      />
    );
  }

  if (link === null) {
    return (
      <Ending
        icon={MonitorSmartphone}
        title="Code not valid"
        body="Scan the code on your Apple TV again."
        primary={<Button label="Done" onPress={leave} />}
      />
    );
  }

  return <SetUpTvFlow link={link} server={connection} me={phase.me} />;
}
