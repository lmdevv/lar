import { accountUrlOf } from "@lar-media/mobile-core/accounts";
import type { UserId } from "@lar-media/mobile-core/accounts";
import { expiresInLine } from "@lar-media/mobile-core/device-code";
import { useSignInQrInvite } from "@lar-media/mobile-core/sign-in-react";
import { QrCode } from "lucide-react-native";
import { ActivityIndicator, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import { useServer } from "@/session/connection";

/** Props for `SignInQr`. */
export interface SignInQrProps {
  readonly userId: UserId;
  /** Who the code signs in, for VoiceOver. */
  readonly username: string;
  /** The line for a session the core refuses a sign-in invite to (`Forbidden`). */
  readonly forbidden: string;
  /** What to do with the code, shown above it. */
  readonly hint?: string;
}

/**
 * A sign-in invite for a person as a QR code that another phone scans to sign in as them, once,
 * within 15 minutes. Opening the screen makes it; it counts down, and New Code makes another.
 */
export function SignInQr({ userId, username, forbidden, hint }: SignInQrProps) {
  const { moviesUrl } = useServer();

  const {
    state: made,
    now,
    again,
  } = useSignInQrInvite({
    accountUrl: accountUrlOf(moviesUrl),
    userId,
    forbidden,
  });

  if (made.status === "making") {
    return <ActivityIndicator className="py-10" colorClassName="accent-text-muted" />;
  }

  if (made.status === "failed" || now >= made.invite.expiresAt) {
    return (
      <CalmState
        placement="top"
        icon={QrCode}
        title={made.status === "failed" ? "Can’t make a code" : "Code expired"}
        {...(made.status === "failed" ? { description: made.message } : {})}
        actions={
          made.status === "failed" && made.refused ? null : (
            <Button label="New Code" onPress={again} />
          )
        }
      />
    );
  }

  return (
    <View className="gap-4">
      {hint === undefined ? null : (
        <Text variant="subheading" className="mt-12">
          {hint}
        </Text>
      )}
      <ScanCode value={made.invite.link} label={`Sign-in code for ${username}`} />
      <Text variant="secondary" tone="muted" className="text-center">
        {`${expiresInLine(made.invite.expiresAt, now)} · Works once`}
      </Text>
    </View>
  );
}
