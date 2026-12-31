import { router } from "expo-router";
import { ArrowRight, ScanQrCode } from "lucide-react-native";
import { Image, View } from "react-native";

import { Button } from "@/components/ui/button";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";

import mark from "../../../assets/images/splash.png";

export default function Welcome() {
  return (
    <Screen>
      <View className="items-center gap-6 pt-24 pb-10">
        <Image source={mark} className="size-28" accessibilityIgnoresInvertColors />
        <Text variant="title" className="text-center" accessibilityRole="header">
          {"Your photos,\nyour server"}
        </Text>
      </View>
      <Button label="Connect" icon={ArrowRight} onPress={() => router.push("/connect")} />
      <Button
        label="Scan QR code"
        icon={ScanQrCode}
        variant="secondary"
        onPress={() => router.push("/scan-qr-code")}
      />
    </Screen>
  );
}
