import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { useLocalSearchParams } from "expo-router";
import { useState } from "react";

import { LinkWithoutForm } from "@/components/entry/link-unavailable";
import { Button } from "@/components/ui/button";
import { Failure } from "@/components/ui/failure";
import { Field } from "@/components/ui/field";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { accountFailureLine, passwordProblem } from "@/lib/account-form";
import { linkState } from "@/lib/link-state";
import { useSignIn } from "@/session/sign-in";

type ResetLink = Awaited<ReturnType<PlatformSdk["core"]["accounts"]["resetLinks"]["lookup"]>>;

export default function ResetPassword() {
  const { token } = useLocalSearchParams<{ token: string }>();
  const lookup = usePlatformQuery(usePlatform().core.accounts.resetLinks.lookup, { code: token });
  const [openedAt] = useState(Date.now);
  // Resetting spends the link, so the form stays while the core reports it gone.
  const [resetting, setResetting] = useState<ResetLink | null>(null);
  const state = linkState(lookup, openedAt);
  const reset = resetting ?? (state === "open" && lookup.status === "success" ? lookup.data : null);

  return (
    <Screen hasFields>
      {reset !== null ? (
        <ResetForm token={token} reset={reset} onResetting={setResetting} />
      ) : (
        <LinkWithoutForm kind="reset" state={state} lookup={lookup} />
      )}
    </Screen>
  );
}

function ResetForm({
  token,
  reset,
  onResetting,
}: {
  readonly token: string;
  readonly reset: ResetLink;
  readonly onResetting: (reset: ResetLink | null) => void;
}) {
  const signIn = useSignIn();
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const submit = async () => {
    if (pending || password === "") return;

    const problem = passwordProblem(password);

    if (problem !== null) {
      setFailure(problem);

      return;
    }

    setPending(true);
    setFailure(null);
    onResetting(reset);

    try {
      await signIn.resetPassword({ code: token, password });
    } catch (cause) {
      onResetting(null);
      setFailure(accountFailureLine(cause));
      setPending(false);
    }
  };

  return (
    <>
      <Text>{`Choose a new password for ${reset.username}.`}</Text>
      <Field
        label="New password"
        placeholder="At least 8 characters"
        value={password}
        onChangeText={(text) => {
          setPassword(text);
          setFailure(null);
        }}
        secureTextEntry
        textContentType="newPassword"
        autoComplete="new-password"
        returnKeyType="go"
        onSubmitEditing={() => void submit()}
      />
      <Failure message={failure} />
      <Button
        label="Reset password"
        pending={pending ? "Resetting…" : null}
        disabled={password === ""}
        onPress={() => void submit()}
      />
    </>
  );
}
