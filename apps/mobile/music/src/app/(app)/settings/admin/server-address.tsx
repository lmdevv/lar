import { Monitor, Share } from "lucide-react-native";
import { View } from "react-native";

import { RequireAccess } from "@/components/settings/access";
import { shareLink } from "@/components/settings/clipboard";
import { NavGlyph } from "@/components/settings/nav-glyph";
import { Button } from "@/components/ui/button";
import { Page } from "@/components/ui/page";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import { hostOf } from "@/lib/links";
import { useConnection } from "@/session/connection";

const TITLE = "Server address";

/** The server's address as a QR code, which a phone scans to connect. */
function ServerAddress() {
  const { mediaUrl } = useConnection();

  return (
    <Page title={TITLE} bottom="plain" trailing={<NavGlyph icon={Monitor} />}>
      <View className="gap-4 pt-8">
        <ScanCode value={mediaUrl} label={`QR code for ${hostOf(mediaUrl)}`} />
        <Text variant="mono" selectable className="text-center">
          {mediaUrl}
        </Text>
      </View>
      <View className="pt-6">
        <Button
          label="Share"
          icon={Share}
          variant="secondary"
          onPress={() => void shareLink(mediaUrl)}
        />
      </View>
    </Page>
  );
}

export default function Screen() {
  return (
    <RequireAccess capability="admin" title={TITLE}>
      {() => <ServerAddress />}
    </RequireAccess>
  );
}

export { RouteFailure as ErrorBoundary } from "@/components/settings/route-failure";
