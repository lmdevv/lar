import { describeFailure } from "@lar-media/mobile-core/failure";
import { Predicate } from "effect";
import { Clock, Lock, Share } from "lucide-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { shareLink } from "@/components/settings/clipboard";
import { useNow } from "@/components/settings/use-now";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Page } from "@/components/ui/page";
import { Row } from "@/components/ui/row";
import { ScanCode } from "@/components/ui/scan-code";
import { Text } from "@/components/ui/text";
import {
  approvalAddress,
  approvalLink,
  codeGroups,
  expiresInLine,
  spokenCode,
} from "@/lib/device-code";
import { useServer } from "@/session/connection";
import { useSignIn } from "@/session/sign-in";

const TITLE = "Sign in with a code";

type Attempt =
  | { readonly kind: "starting" }
  | {
      readonly kind: "waiting";
      readonly userCode: string;
      /** The account client's approval page for the code, which the QR code holds. */
      readonly link: string;
      readonly expiresAt: number;
    }
  | { readonly kind: "expired" }
  | { readonly kind: "failed"; readonly message: string };

/** Starts a device sign-in, then waits for another device to approve its code. */
const useDeviceSignIn = (): Attempt => {
  const { startDeviceSignIn } = useSignIn();
  const { mediaUrl } = useServer();
  const [attempt, setAttempt] = useState<Attempt>({ kind: "starting" });

  useEffect(() => {
    const stop = new AbortController();

    void (async () => {
      try {
        const pending = await startDeviceSignIn();

        if (stop.signal.aborted) return;
        setAttempt({
          kind: "waiting",
          userCode: pending.userCode,
          link: approvalLink(mediaUrl, pending.userCode),
          expiresAt: pending.expiresAt,
        });
        await pending.complete({ signal: stop.signal });
      } catch (cause) {
        if (stop.signal.aborted) return;
        setAttempt(
          Predicate.isTagged(cause, "DeviceSignInRefused")
            ? { kind: "expired" }
            : { kind: "failed", message: describeFailure(cause) },
        );
      }
    })();

    return () => stop.abort();
  }, [startDeviceSignIn, mediaUrl]);

  return attempt;
};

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
  const attempt = useDeviceSignIn();
  const now = useNow(1000);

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
            value={attempt.link}
            label={`QR code for code ${spokenCode(attempt.userCode)}`}
          />
          <CodeBoxes userCode={attempt.userCode} />
          <Text variant="secondary" tone="muted" className="text-center">
            {expiresInLine(attempt.expiresAt, now)}
          </Text>
          <Row
            leading={{ kind: "icon", icon: Share, tone: "muted" }}
            title="Waiting for approval"
            subtitle={approvalAddress(attempt.link)}
            onPress={() => void shareLink(attempt.link)}
          />
        </View>
      ) : null}
    </Page>
  );
}
