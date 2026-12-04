import type { UserId } from "@lar-media/mobile-core/accounts";
import { describeFailure, isFailure } from "@lar-media/mobile-core/failure";
import { useMakeSignInInvite } from "@lar-media/mobile-core/use-accounts";
import type { MadeInvite } from "@lar-media/mobile-core/use-accounts";
import { QrCode } from "lucide-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import { expiresInLine } from "@/lib/device-code";
import { useServer } from "@/session/connection";

import { useNow } from "./use-now";

type Made =
  | { readonly status: "making" }
  | { readonly status: "made"; readonly invite: MadeInvite }
  /** `refused` when the core refused this session one, which a new code won't change. */
  | { readonly status: "failed"; readonly message: string; readonly refused: boolean };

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
  const { mediaUrl } = useServer();
  const make = useMakeSignInInvite(mediaUrl);
  const [made, setMade] = useState<Made>({ status: "making" });
  const now = useNow(1000);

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
