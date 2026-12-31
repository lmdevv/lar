import { expiresInLine } from "@lar-media/mobile-core/device-code";
import { useSignInQrInvite } from "@lar-media/mobile-core/sign-in-react";
import { QrCode } from "lucide-react-native";
import { View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { ScanCode } from "@/components/ui/scan-code";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import type { Me } from "@/lib/me";
import { useConnection } from "@/session/connection";
import { useMe } from "@/session/session-phase";

/**
 * A sign-in invite for `me` as a QR code. Opening the page makes it; it counts down, and New code
 * makes another.
 */
function SignInQr({ me }: { readonly me: Me }) {
  const { mediaUrl } = useConnection();

  const { state, now, again } = useSignInQrInvite({
    accountUrl: mediaUrl,
    userId: me.userId,
    forbidden: "Sign in with your password to add a device.",
  });

  if (state.status === "making") return null;

  if (state.status === "failed") {
    return (
      <CalmState
        icon={QrCode}
        title="Can’t make a code"
        body={state.message}
        {...(state.refused ? {} : { actions: <Button label="Try again" onPress={again} /> })}
      />
    );
  }

  if (now >= state.invite.expiresAt) {
    return (
      <CalmState
        icon={QrCode}
        title="This code has expired"
        actions={<Button label="New code" onPress={again} />}
      />
    );
  }

  return (
    <View className="gap-6 pt-4">
      <Text className="text-center">Scan this with your other device to sign it in as you.</Text>
      <ScanCode value={state.invite.link} label={`Sign-in code for ${me.username}`} />
      <Text variant="label" tone="muted" className="text-center">
        {`${expiresInLine(state.invite.expiresAt, now)} · Works once`}
      </Text>
    </View>
  );
}

/** Add a device: a QR code that signs another phone in as the person, once, within 15 minutes. */
export default function AddDevice() {
  const me = useMe();

  return (
    <Screen>
      <SignInQr me={me} />
    </Screen>
  );
}
