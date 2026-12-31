import { displayHost } from "@lar-media/mobile-core/server";
import { router } from "expo-router";
import { House } from "lucide-react-native";
import { Linking } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { Screen } from "@/components/ui/screen";
import { useConnection } from "@/session/connection";

/**
 * The server has no owner yet. Its first account is made in a browser, where the rest of a new
 * server's setup is; the app follows the server and shows Sign in once there is one.
 */
export default function ServerSetup() {
  const { mediaUrl } = useConnection();

  return (
    <Screen>
      <CalmState
        icon={House}
        title="This server is new"
        body={`Create its first account at ${displayHost(mediaUrl)}, then come back here.`}
        actions={
          <>
            <Button label="Open in browser" onPress={() => void Linking.openURL(mediaUrl)} />
            <Button
              label="Use a different server"
              variant="secondary"
              onPress={() => router.push("/change-server")}
            />
          </>
        }
      />
    </Screen>
  );
}
