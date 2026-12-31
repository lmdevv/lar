import {
  approvalAddress,
  codeGroups,
  expiresInLine,
  spokenCode,
  useSecondClock,
} from "@lar-media/mobile-core/device-code";
import { useDeviceSignIn } from "@lar-media/mobile-core/sign-in-react";
import { CircleAlert, Clock, Share as ShareIcon } from "lucide-react-native";
import { useState } from "react";
import { Share, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { ScanCode } from "@/components/ui/scan-code";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { useConnection } from "@/session/connection";
import { useSignIn } from "@/session/sign-in";

function CodeBoxes({ userCode }: { readonly userCode: string }) {
  return (
    <View
      accessible
      accessibilityLabel={`Code ${spokenCode(userCode)}`}
      className="flex-row justify-center gap-3"
    >
      {codeGroups(userCode).map((group, groupIndex) => (
        <View key={groupIndex} className="flex-row gap-1.5">
          {group.map((character, index) => (
            <View
              key={index}
              className="h-14 w-9 items-center justify-center rounded-control bg-surface"
            >
              <Text variant="code" maxFontSizeMultiplier={1}>
                {character}
              </Text>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}

/** Each round of asking for a code mounts afresh, so Get a new code starts a new sign-in. */
export default function SignInWithCode() {
  const [round, setRound] = useState(0);

  return (
    <Screen>
      <DeviceSignIn key={round} again={() => setRound((current) => current + 1)} />
    </Screen>
  );
}

/**
 * This app's code as a QR code and in boxes, for a signed-in device to scan or type, counting down
 * to its end. Approval signs the app in.
 */
function DeviceSignIn({ again }: { readonly again: () => void }) {
  const { startDeviceSignIn } = useSignIn();
  const { mediaUrl } = useConnection();
  const attempt = useDeviceSignIn(startDeviceSignIn, mediaUrl);
  const now = useSecondClock(attempt.kind === "waiting");

  if (attempt.kind === "starting") return null;

  if (attempt.kind !== "waiting") {
    const expired = attempt.kind === "expired";

    return (
      <CalmState
        icon={expired ? Clock : CircleAlert}
        title={expired ? "This code has expired" : "Can’t get a code"}
        {...(attempt.kind === "failed" ? { body: attempt.message } : {})}
        actions={<Button label="Get a new code" onPress={again} />}
      />
    );
  }

  return (
    <View className="gap-6 pt-4">
      <Text className="text-center">
        Scan this on a device that is signed in, or enter the code.
      </Text>
      <ScanCode
        value={attempt.verificationUrl}
        label={`QR code for code ${spokenCode(attempt.userCode)}`}
      />
      <CodeBoxes userCode={attempt.userCode} />
      <Text variant="label" tone="muted" className="text-center">
        {`${approvalAddress(attempt.verificationUrl)}\n${expiresInLine(attempt.expiresAt, now)}`}
      </Text>
      <Button
        label="Share link"
        icon={ShareIcon}
        variant="secondary"
        onPress={() => void Share.share({ url: attempt.verificationUrl })}
      />
    </View>
  );
}
