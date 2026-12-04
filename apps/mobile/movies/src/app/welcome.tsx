import { router } from "expo-router";
import { ScanQrCode } from "lucide-react-native";
import { View } from "react-native";

import welcomeArt from "../../assets/images/welcome.jpg";

import { Button } from "@/components/ui/button";
import { BundledImage } from "@/components/ui/image";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";

export default function Welcome() {
  return (
    <Screen
      scroll
      readable
      contentClassName="regular:justify-center regular:pb-24"
      header={
        <View className="h-16 flex-row items-center">
          <Text variant="largeTitle" accessibilityRole="header">
            Lar Movies
          </Text>
        </View>
      }
    >
      <View className="h-20 regular:hidden" />
      <BundledImage
        source={welcomeArt}
        contentFit="cover"
        accessibilityIgnoresInvertColors
        className="h-47.5 w-full rounded-card"
      />
      <Text variant="display">{"Your cinema.\nEverywhere."}</Text>
      <View className="h-4" />
      <Button label="Connect to Server" onPress={() => router.push("/connect")} />
      <Button
        label="Scan QR Code"
        variant="secondary"
        icon={ScanQrCode}
        onPress={() => router.push("/scan-qr-code")}
      />
      <Button label="Open an Invite" variant="plain" onPress={() => router.push("/open-invite")} />
    </Screen>
  );
}
