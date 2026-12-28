/**
 * Sign-in from a phone or browser, by QR code or by typing a short code.
 */
import { approvalAddress, codeGroups, spokenCode } from "@lar-media/mobile-core/device-code";
import { QrCode } from "@lar-media/mobile-core/qr-code";
import { useDeviceSignIn } from "@lar-media/mobile-core/sign-in-react";
import type { SignIns } from "@lar-media/mobile-core/sign-in-react";
import { useEffect, useState } from "react";
import { StyleSheet, Text, View } from "react-native";

import { FocusButton } from "../controls";
import { LoadingCube, ProductCube } from "../cube";
import { TvLoading, TvScreen } from "../layout";
import { useTvTheme } from "../theme";
import { useTvSetupContext } from "../tv-setup";
import { TYPE } from "../type";

const QR_SIZE = 440;

/** The room an address and a code need, held so nothing moves when they arrive. */
const MESSAGE_HEIGHT = 198;

const failureOf = (attempt: ReturnType<typeof useDeviceSignIn>): string | null => {
  if (attempt.kind === "expired") return "This code expired.";

  return attempt.kind === "failed" ? attempt.message : null;
};

/** Props for `TvDeviceCodeScreen`. */
export interface TvDeviceCodeScreenProps {
  readonly appName: string;
  readonly mediaUrl: string;
  readonly startDeviceSignIn: SignIns["startDeviceSignIn"];
  readonly onChangeServer: () => void;
}

function DeviceCodeAttemptView({
  appName,
  mediaUrl,
  startDeviceSignIn,
  onRetry,
  onChangeServer,
}: TvDeviceCodeScreenProps & { readonly onRetry: () => void }) {
  const theme = useTvTheme();
  const setup = useTvSetupContext();
  const attempt = useDeviceSignIn(startDeviceSignIn, mediaUrl);

  const failure = failureOf(attempt);

  useEffect(() => {
    if (setup.state.kind === "signingIn" && attempt.kind === "waiting") {
      setup.sendUserCode(attempt.userCode);
    }
  }, [setup, attempt]);

  useEffect(() => {
    if (
      (setup.state.kind === "signingIn" || setup.state.kind === "approved") &&
      (attempt.kind === "expired" || attempt.kind === "failed")
    ) {
      setup.end();
    }
  }, [setup, attempt.kind]);

  const settingUp =
    (setup.state.kind === "signingIn" || setup.state.kind === "approved") &&
    attempt.kind !== "expired" &&
    attempt.kind !== "failed";

  if (attempt.kind === "finishing" || settingUp) {
    return (
      <TvScreen field="lit">
        <TvLoading label="Signing in" />
      </TvScreen>
    );
  }

  return (
    <TvScreen field="lit" padded>
      <View style={styles.columns}>
        <View style={styles.words}>
          <ProductCube size={132} />
          <Text style={[TYPE.hero, styles.title, { color: theme.text }]}>Sign in</Text>

          <View style={styles.message}>
            {attempt.kind === "waiting" ? (
              <>
                <Text style={[TYPE.body, { color: theme.textMuted }]}>
                  Scan with your phone, or open{" "}
                  <Text style={{ color: theme.text }}>
                    {approvalAddress(attempt.verificationUrl)}
                  </Text>
                </Text>
                <Text
                  accessibilityLabel={`Code ${spokenCode(attempt.userCode)}`}
                  style={[styles.code, { color: theme.text }]}
                >
                  {codeGroups(attempt.userCode)
                    .map((group) => group.join(""))
                    .join("-")}
                </Text>
              </>
            ) : null}

            {failure === null ? null : (
              <Text style={[TYPE.body, { color: theme.danger }]}>{failure}</Text>
            )}
          </View>

          <View style={styles.actions}>
            <FocusButton label="New code" rank="primary" preferredFocus onPress={onRetry} />
            <FocusButton label="Change server" muted onPress={onChangeServer} />
          </View>
        </View>

        {attempt.kind === "waiting" ? (
          <View style={styles.qr}>
            <QrCode
              value={attempt.verificationUrl}
              size={QR_SIZE}
              label={`Sign-in QR code for ${appName}`}
            />
          </View>
        ) : null}
        {attempt.kind === "starting" ? (
          <View style={styles.qrWait}>
            <LoadingCube label="Getting a sign-in code" />
          </View>
        ) : null}
      </View>
    </TvScreen>
  );
}

/** Shows a QR code and a short code until someone approves this TV from another device. */
export function TvDeviceCodeScreen(props: TvDeviceCodeScreenProps) {
  const [attemptKey, setAttemptKey] = useState(0);
  const { end } = useTvSetupContext();

  useEffect(() => {
    return () => {
      end();
    };
  }, [end]);

  return (
    <DeviceCodeAttemptView
      key={attemptKey}
      {...props}
      onRetry={() => setAttemptKey((count) => count + 1)}
    />
  );
}

const styles = StyleSheet.create({
  columns: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  words: {
    width: 960,
  },
  title: {
    marginTop: 32,
    marginBottom: 16,
  },
  code: {
    marginTop: 40,
    fontFamily: "GeistMono-Medium",
    fontSize: 104,
    lineHeight: 116,
    letterSpacing: -2,
  },
  message: {
    minHeight: MESSAGE_HEIGHT,
  },
  actions: {
    marginTop: 48,
    flexDirection: "row",
    gap: 12,
  },
  qr: {
    borderRadius: 12,
    overflow: "hidden",
  },
  qrWait: {
    width: QR_SIZE,
    alignItems: "center",
  },
});
