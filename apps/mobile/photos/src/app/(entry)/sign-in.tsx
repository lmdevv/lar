import { displayHost } from "@lar-media/mobile-core/server";
import { router, Stack } from "expo-router";
import { Server } from "lucide-react-native";
import { useRef, useState } from "react";
import type { ComponentRef } from "react";
import type { TextInput } from "react-native";

import { Button } from "@/components/ui/button";
import { Failure } from "@/components/ui/failure";
import { Field } from "@/components/ui/field";
import { Row } from "@/components/ui/row";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { signInFailureLine } from "@/lib/account-form";
import { useConnection } from "@/session/connection";
import { useSessionPhase } from "@/session/session-phase";
import { useSignIn } from "@/session/sign-in";

const scanItem = () => [
  {
    type: "button" as const,
    label: "Scan QR code",
    icon: { type: "sfSymbol" as const, name: "qrcode.viewfinder" as const },
    accessibilityLabel: "Scan QR code",
    onPress: () => router.push("/scan-qr-code"),
  },
];

/**
 * Who this app last signed in as on the server, whose password it asks for again once its own
 * session ended rather than using the phone's grant (D59); empty before anyone signed in here.
 */
const useLastUsername = (): string => {
  const phase = useSessionPhase();

  return phase.kind === "signedOut" ? (phase.person?.username ?? "") : "";
};

export default function SignIn() {
  const signIn = useSignIn();
  const { mediaUrl } = useConnection();
  const passwordField = useRef<ComponentRef<typeof TextInput>>(null);
  const lastUsername = useLastUsername();
  const [username, setUsername] = useState(lastUsername);
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const complete = username.trim() !== "" && password !== "";

  const submit = async () => {
    if (!complete || pending) return;

    setPending(true);
    setFailure(null);

    try {
      await signIn.password({ username: username.trim(), password });
    } catch (cause) {
      setFailure(signInFailureLine(cause));
      setPending(false);
    }
  };

  return (
    <Screen hasFields>
      <Stack.Screen options={{ unstable_headerRightItems: scanItem }} />
      <Row
        icon={Server}
        title={displayHost(mediaUrl)}
        opens
        onPress={() => router.push("/change-server")}
        accessibilityHint="Uses a different server"
      />
      <Field
        label="Username"
        value={username}
        onChangeText={(text) => {
          setUsername(text);
          setFailure(null);
        }}
        textContentType="username"
        autoComplete="username"
        autoCapitalize="none"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => passwordField.current?.focus()}
      />
      <Field
        ref={passwordField}
        label="Password"
        value={password}
        onChangeText={(text) => {
          setPassword(text);
          setFailure(null);
        }}
        secureTextEntry
        textContentType="password"
        autoComplete="current-password"
        returnKeyType="go"
        onSubmitEditing={() => void submit()}
      />
      <Failure message={failure} />
      <Button
        label="Sign in"
        pending={pending ? "Signing in…" : null}
        disabled={!complete}
        onPress={() => void submit()}
      />
      <Button
        label="Sign in with a code"
        variant="secondary"
        onPress={() => router.push("/sign-in-code")}
      />
      <Text variant="label" tone="muted" className="text-center">
        Forgot your password? Ask an admin for a reset link.
      </Text>
    </Screen>
  );
}
