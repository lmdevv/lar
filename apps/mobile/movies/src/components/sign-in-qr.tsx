import { accountUrlOf } from "@lar-media/mobile-core/accounts";
import type { UserId } from "@lar-media/mobile-core/accounts";
import { describeFailure, isFailure } from "@lar-media/mobile-core/failure";
import { useMakeSignInInvite } from "@lar-media/mobile-core/use-accounts";
import type { MadeInvite } from "@lar-media/mobile-core/use-accounts";
import { QrCode } from "lucide-react-native";
import { useEffect, useState } from "react";
import { ActivityIndicator, View } from "react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import { expiresInLine } from "@/lib/device-code";
import { useSecondClock } from "@/lib/use-second-clock";
import { useServer } from "@/session/connection";

type Made =
  | { readonly status: "making" }
  | { readonly status: "made"; readonly invite: MadeInvite }
  /** `refused` when the core refused this session one, which a new code won't change. */
  | { readonly status: "failed"; readonly message: string; readonly refused: boolean };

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
export function SignInQr(props: SignInQrProps) {
  const [round, setRound] = useState(0);

  return <SignInQrRound key={round} {...props} again={() => setRound((current) => current + 1)} />;
}

function SignInQrRound({
  userId,
  username,
  forbidden,
  hint,
  again,
}: SignInQrProps & { readonly again: () => void }) {
  const { moviesUrl } = useServer();
  const make = useMakeSignInInvite(accountUrlOf(moviesUrl));
  const [made, setMade] = useState<Made>({ status: "making" });
  const now = useSecondClock(made.status === "made");

  useEffect(() => {
    const stop = new AbortController();

    void (async () => {
      try {
        const invite = await make(userId);

        if (!stop.signal.aborted) setMade({ status: "made", invite });
      } catch (cause) {
        if (stop.signal.aborted) return;
        const refused = isFailure(cause, "Forbidden");

        setMade({
          status: "failed",
          message: refused ? forbidden : describeFailure(cause),
          refused,
        });
      }
    })();

    return () => stop.abort();
  }, [make, userId, forbidden]);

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
