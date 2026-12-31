import { codeLetters, shownCode } from "@lar-media/mobile-core/device-code";
import { USER_CODE_LENGTH, formatUserCode } from "@lar-media/mobile-core/scanned-code";
import { router } from "expo-router";
import { ScanQrCode } from "lucide-react-native";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/field";
import { Screen } from "@/components/ui/screen";

/** The code another device shows for its sign-in, typed in or scanned. */
export default function ApproveDevice() {
  const [letters, setLetters] = useState("");
  const userCode = formatUserCode(letters);

  const next = () => {
    if (userCode !== null) {
      router.push({ pathname: "/approve-device/[userCode]", params: { userCode } });
    }
  };

  return (
    <Screen hasFields>
      <Field
        label="Code on the other device"
        value={shownCode(letters)}
        onChangeText={(typed) => setLetters(codeLetters(typed))}
        autoCapitalize="characters"
        autoComplete="one-time-code"
        textContentType="oneTimeCode"
        maxLength={USER_CODE_LENGTH + 1}
        returnKeyType="go"
        onSubmitEditing={next}
        autoFocus
      />
      <Button label="Continue" disabled={userCode === null} onPress={next} />
      <Button
        label="Scan QR code"
        icon={ScanQrCode}
        variant="secondary"
        onPress={() => router.push("/scan-qr-code")}
      />
    </Screen>
  );
}
