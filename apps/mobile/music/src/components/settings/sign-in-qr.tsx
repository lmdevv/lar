import type { UserId } from "@lar-media/mobile-core/accounts";
import { expiresInLine } from "@lar-media/mobile-core/device-code";
import { useSignInQrInvite } from "@lar-media/mobile-core/sign-in-react";
import { QrCode } from "lucide-react-native";
import { View } from "react-native";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import { useServer } from "@/session/connection";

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
 * within 15 minutes. Opening the page makes it; it counts down, and New code makes another.
 */
export function SignInQr({ userId, username, forbidden, hint }: SignInQrProps) {
  const { mediaUrl } = useServer();

  const {
    state: made,
    now,
    again,
  } = useSignInQrInvite({
    accountUrl: mediaUrl,
    userId,
    forbidden,
  });

  if (made.status === "making") return null;

  if (made.status === "failed" || now >= made.invite.expiresAt) {
    return (
      <EmptyState
        icon={QrCode}
        title={made.status === "failed" ? "Can’t make\na code." : "This code\nhas expired."}
        body={made.status === "failed" ? made.message : "Make a new one to sign in."}
        {...(made.status === "failed" && made.refused
          ? {}
          : { primary: <Button label="New code" onPress={again} /> })}
      />
    );
  }

  return (
    <View className="gap-4 pt-8">
      {hint === undefined ? null : <Text variant="subheading">{hint}</Text>}
      <ScanCode value={made.invite.link} label={`Sign-in code for ${username}`} />
      <Text variant="secondary" tone="muted" className="text-center">
        {`${expiresInLine(made.invite.expiresAt, now)} · Works once`}
      </Text>
    </View>
  );
}
