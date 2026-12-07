import { codeLetters, shownCode } from "@lar-media/mobile-core/device-code";
import { USER_CODE_LENGTH, formatUserCode } from "@lar-media/mobile-core/scanned-code";
import { router, useLocalSearchParams } from "expo-router";
import { MonitorSmartphone, ScanQrCode } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";

import { RequireAccess } from "@/components/settings/access";
import { NavGlyph } from "@/components/settings/nav-glyph";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Page } from "@/components/ui/page";

const TITLE = "Approve a device";

/** Approve a device: the code another device shows for its sign-in, typed in. */
function EnterCode() {
  const params = useLocalSearchParams<{ code?: string }>();
  const [letters, setLetters] = useState(() => codeLetters(params.code ?? ""));
  const userCode = formatUserCode(letters);

  const next = () => {
    if (userCode !== null) {
      router.push({ pathname: "/approve-device/[userCode]", params: { userCode } });
    }
  };

  return (
    <Page title={TITLE} bottom="plain" trailing={<NavGlyph icon={MonitorSmartphone} />}>
      <Field
        label="Device code"
        value={shownCode(letters)}
        onChangeText={(typed) => setLetters(codeLetters(typed))}
        autoCapitalize="characters"
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        maxLength={USER_CODE_LENGTH + 1}
        returnKeyType="go"
        onSubmitEditing={next}
        autoFocus={letters === ""}
      />
      <View className="pt-6">
        <Button label="Continue" disabled={userCode === null} onPress={next} />
      </View>
      <View className="pt-3">
        <Button
          label="Scan QR code"
          icon={ScanQrCode}
          variant="secondary"
          onPress={() => router.push("/scan-qr-code")}
        />
      </View>
    </Page>
  );
}

export default function Screen() {
  return (
    <RequireAccess capability="devices" title={TITLE}>
      {() => <EnterCode />}
    </RequireAccess>
  );
}

export { RouteFailure as ErrorBoundary } from "@/components/settings/route-failure";
