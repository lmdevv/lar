import {
  approvalAddress,
  codeGroups,
  expiresInLine,
  spokenCode,
  useSecondClock,
} from "@lar-media/mobile-core/device-code";
import { useDeviceSignIn } from "@lar-media/mobile-core/sign-in-react";
import { Lock } from "lucide-react-native";
import { useState } from "react";
import { Share, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { ListRow } from "@/components/ui/list-row";
import { NavHeader } from "@/components/ui/nav-header";
import { ScanCode } from "@/components/ui/scan-code";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { useServer } from "@/session/connection";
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
              className="h-16 w-9 items-center justify-center rounded-control bg-surface"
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

/** Each round of asking for a code mounts afresh, so Get a New Code starts a new sign-in. */
export default function SignInWithCode() {
  const [round, setRound] = useState(0);

  return <DeviceSignIn key={round} again={() => setRound((current) => current + 1)} />;
}

function DeviceSignIn({ again }: { readonly again: () => void }) {
  const { startDeviceSignIn } = useSignIn();
  const { mediaUrl } = useServer();
  const attempt = useDeviceSignIn(startDeviceSignIn, mediaUrl);
  const now = useSecondClock(attempt.kind === "waiting");

  if (attempt.kind === "expired" || attempt.kind === "failed") {
    return (
      <Screen readable header={<NavHeader />}>
        <CalmState
          placement="top"
          icon={Lock}
          title={attempt.kind === "expired" ? "Code expired" : "Can’t get a code"}
          description={
            attempt.kind === "expired" ? "Request a new code to sign in." : attempt.message
          }
          actions={<Button label="Get a New Code" onPress={again} />}
        />
      </Screen>
    );
  }

  return (
    <Screen readable scroll header={<NavHeader title="Sign In with a Code" />}>
      <View className="gap-4 px-5 py-4 regular:px-0">
        <View className="h-6" />
        <Text variant="subheading">Scan or enter this code on a signed-in device.</Text>
        {attempt.kind === "waiting" ? (
          <>
            <ScanCode
              value={attempt.verificationUrl}
              label={`QR code for code ${spokenCode(attempt.userCode)}`}
            />
            <CodeBoxes userCode={attempt.userCode} />
            <Text variant="secondary" tone="muted">
              {expiresInLine(attempt.expiresAt, now)}
            </Text>
            <ListRow
              icon={Lock}
              title="Waiting for Approval"
              subtitle={approvalAddress(attempt.verificationUrl)}
              onPress={() => void Share.share({ url: attempt.verificationUrl })}
            />
          </>
        ) : null}
      </View>
    </Screen>
  );
}
