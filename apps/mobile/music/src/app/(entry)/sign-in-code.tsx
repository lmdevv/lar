import {
  approvalAddress,
  codeGroups,
  expiresInLine,
  spokenCode,
  useSecondClock,
} from "@lar-media/mobile-core/device-code";
import { useDeviceSignIn } from "@lar-media/mobile-core/sign-in-react";
import { Clock, Lock, Share } from "lucide-react-native";
import { useState } from "react";
import { View } from "react-native";

import { shareLink } from "@/components/settings/clipboard";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { Row } from "@/components/ui/row";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import { useServer } from "@/session/connection";
import { useSignIn } from "@/session/sign-in";

const TITLE = "Sign in with a code";

function CodeBoxes({ userCode }: { readonly userCode: string }) {
  return (
    <View
      accessible
      accessibilityLabel={`Code ${spokenCode(userCode)}`}
      className="flex-row justify-center gap-3"
    >
      {codeGroups(userCode).map((group, groupIndex) => (
        <View key={groupIndex} className="flex-row gap-ios-6">
          {group.map((character, index) => (
            <View
              key={index}
              className="h-16 w-ios-36 items-center justify-center rounded-lg bg-surface"
            >
              <Text variant="title" maxFontSizeMultiplier={1}>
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

  return <DeviceSignIn key={round} again={() => setRound((current) => current + 1)} />;
}

/**
 * Sign in with a code: this app's code as a QR code and in boxes, for a signed-in device to scan
 * or type, counting down to its end. Approval signs the app in.
 */
function DeviceSignIn({ again }: { readonly again: () => void }) {
  const { startDeviceSignIn } = useSignIn();
  const { mediaUrl } = useServer();
  const attempt = useDeviceSignIn(startDeviceSignIn, mediaUrl);
  const now = useSecondClock(attempt.kind === "waiting");

  if (attempt.kind === "expired" || attempt.kind === "failed") {
    return (
      <Page title={TITLE} bottom="plain">
        <EmptyState
          icon={attempt.kind === "expired" ? Clock : Lock}
          title={attempt.kind === "expired" ? "This code\nhas expired." : "Can’t get\na code."}
          body={attempt.kind === "expired" ? "Get a new code to sign in." : attempt.message}
          primary={<Button label="Get a new code" onPress={again} />}
        />
      </Page>
    );
  }

  return (
    <Page title={TITLE} bottom="plain">
      <Text variant="subheading" className="pt-6 pb-6">
        Scan or enter this code on a signed-in device.
      </Text>
      {attempt.kind === "waiting" ? (
        <View className="gap-4">
          <ScanCode
            value={attempt.verificationUrl}
            label={`QR code for code ${spokenCode(attempt.userCode)}`}
          />
          <CodeBoxes userCode={attempt.userCode} />
          <Text variant="secondary" tone="muted" className="text-center">
            {expiresInLine(attempt.expiresAt, now)}
          </Text>
          <Row
            leading={{ kind: "icon", icon: Share, tone: "muted" }}
            title="Waiting for approval"
            subtitle={approvalAddress(attempt.verificationUrl)}
            onPress={() => void shareLink(attempt.verificationUrl)}
          />
        </View>
      ) : null}
    </Page>
  );
}
