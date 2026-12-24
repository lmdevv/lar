import { Share as ShareIcon } from "lucide-react-native";
import { Share } from "react-native";

import { OwnerScreen } from "@/components/owner/parts";
import { Button } from "@/components/ui/button";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import { displayHost } from "@lar-media/movies-core/local-network";
import { useServer } from "@/session/connection";

/** The server's address as a QR code, which a phone scans to connect. */
export default function ServerAddress() {
  const { mediaUrl } = useServer();

  return (
    <OwnerScreen title="Server Address" fallback="/owner/server">
      <ScanCode value={mediaUrl} label={`QR code for ${displayHost(mediaUrl)}`} />
      <Text variant="mono" selectable className="text-center">
        {mediaUrl}
      </Text>
      <Button
        label="Share"
        icon={ShareIcon}
        variant="secondary"
        onPress={() => void Share.share({ url: mediaUrl })}
      />
    </OwnerScreen>
  );
}
