import { can } from "@/lib/capabilities";
import { useFollowedRelease } from "@lar-media/mobile-core/server-release";
import { Option } from "effect";
import Constants from "expo-constants";
import { router } from "expo-router";
import {
  CircleArrowDown,
  Info,
  Key,
  Monitor,
  MonitorSmartphone,
  Music,
  QrCode,
  Settings,
  Users,
} from "lucide-react-native";
import { View } from "react-native";

import { Page } from "@/components/ui/page";
import { Row, RowChevron } from "@/components/ui/row";
import { Text } from "@/components/ui/text";
import { useDownloadSettings } from "@/downloads";
import { downloadsSettingsLine } from "@/lib/downloaded";
import { hostOf } from "@/lib/links";
import { nameOf } from "@lar-media/music-core/models";
import { accountLine } from "@/lib/people";
import { useConnection } from "@/session/connection";

import { useMe } from "./access";
import { NavGlyph } from "./nav-glyph";

/** Personal settings and the way into everything else. */
export function SettingsHub() {
  const me = useMe();
  const { mediaUrl } = useConnection();
  const { usage } = useDownloadSettings();
  const release = useFollowedRelease();
  const app = Constants.expoConfig?.version;

  const server = Option.match(release.server, {
    onNone: () => hostOf(mediaUrl),
    onSome: (serverRelease) => `${hostOf(mediaUrl)} ${serverRelease}`,
  });

  return (
    <Page title="Settings" bottom="plain" trailing={<NavGlyph icon={Info} />}>
      {me === null ? null : (
        <>
          <Row
            leading={{ kind: "icon", icon: Users, tone: "muted" }}
            title={nameOf(me)}
            subtitle={accountLine(me)}
            trailing={<RowChevron />}
            onPress={() => router.push("/settings/account")}
          />
          <Row
            leading={{ kind: "icon", icon: Music, tone: "muted" }}
            title="Playback & appearance"
            subtitle="Quality, theme, and autoplay"
            trailing={<RowChevron />}
            onPress={() => router.push("/settings/playback")}
          />
          <Row
            leading={{ kind: "icon", icon: CircleArrowDown, tone: "muted" }}
            title="Downloads"
            subtitle={downloadsSettingsLine(usage)}
            trailing={<RowChevron />}
            onPress={() => router.push("/settings/downloads")}
          />
          <Row
            leading={{ kind: "icon", icon: Monitor, tone: "muted" }}
            title="Devices"
            subtitle="Listen here or hand off"
            trailing={<RowChevron />}
            onPress={() => router.push("/devices")}
          />
          {can(me, "devices") ? (
            <Row
              leading={{ kind: "icon", icon: MonitorSmartphone, tone: "muted" }}
              title="Approve a device"
              subtitle="Sign in with the code it shows"
              trailing={<RowChevron />}
              onPress={() => router.push("/approve-device")}
            />
          ) : null}
          {can(me, "devices") ? (
            <Row
              leading={{ kind: "icon", icon: QrCode, tone: "muted" }}
              title="Add a device"
              subtitle="Sign in another device as you"
              trailing={<RowChevron />}
              onPress={() => router.push("/add-device")}
            />
          ) : null}
          {can(me, "keys") ? (
            <Row
              leading={{ kind: "icon", icon: Key, tone: "muted" }}
              title="API keys"
              subtitle="Connect your CLI and agents"
              trailing={<RowChevron />}
              onPress={() => router.push("/settings/keys")}
            />
          ) : null}
          <Row
            leading={{ kind: "icon", icon: Users, tone: "muted" }}
            title="Join a Jam"
            subtitle="Paste a Jam link"
            trailing={<RowChevron />}
            onPress={() => router.push("/jam/join")}
          />
          {can(me, "admin") ? (
            <Row
              leading={{ kind: "icon", icon: Settings, tone: "muted" }}
              title="Server administration"
              subtitle="People, libraries, and jobs"
              trailing={<RowChevron />}
              onPress={() => router.push("/settings/admin")}
            />
          ) : null}
        </>
      )}
      <View className="gap-1 pt-mobile-edge">
        {release.advice === null ? null : <Text tone="muted">{`${release.advice.title}.`}</Text>}
        <Text variant="mono" tone="muted">
          {`${app === undefined ? "Lar Music" : `Lar Music ${app}`} · ${server}`}
        </Text>
      </View>
    </Page>
  );
}
