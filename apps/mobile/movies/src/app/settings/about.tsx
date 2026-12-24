import { useFollowedRelease } from "@lar-media/mobile-core/server-release";
import { Option } from "effect";
import Constants from "expo-constants";
import { router } from "expo-router";
import { Info, Server, ShieldCheck } from "lucide-react-native";
import { View } from "react-native";

import { ListRow } from "@/components/ui/list-row";
import { NavHeader } from "@/components/ui/nav-header";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { displayHost } from "@lar-media/movies-core/local-network";
import { useServer } from "@/session/connection";

export default function About() {
  const server = useServer();
  const version = Constants.expoConfig?.version;
  const release = useFollowedRelease();
  const host = displayHost(server.mediaUrl);

  return (
    <Screen readable scroll header={<NavHeader title="About Lar Movies" fallback="/settings" />}>
      <View className="h-12" />
      <Text variant="wordmark" tone="accent" accessibilityRole="header">
        Lar Movies
      </Text>
      {version === undefined ? null : <Text tone="muted">{`Version ${version}`}</Text>}
      <ListRow
        icon={Info}
        title="Open Source Licenses"
        onPress={() => router.push("/settings/licenses")}
      />
      <ListRow
        icon={Server}
        title="Connected Server"
        detail={Option.match(release.server, {
          onNone: () => host,
          onSome: (serverRelease) => `${host} · ${serverRelease}`,
        })}
        onPress={() => router.push("/connected-server")}
      />
      {/* Its own element, which VoiceOver reads; a pressable row's label is its title and detail. */}
      {release.advice === null ? null : (
        <Text variant="meta" tone="muted" className="-mt-3 pl-10">
          {`${release.advice.title}.`}
        </Text>
      )}
      <ListRow
        icon={ShieldCheck}
        title="Privacy"
        onPress={() => router.push("/settings/privacy")}
      />
    </Screen>
  );
}
