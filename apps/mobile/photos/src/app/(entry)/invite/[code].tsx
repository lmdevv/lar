import { expiresInLine, useSecondClock } from "@lar-media/mobile-core/device-code";
import { isFailure } from "@lar-media/mobile-core/failure";
import type { InviteOffer } from "@lar-media/mobile-core/invite-choice";
import { displayHost } from "@lar-media/mobile-core/server";
import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { useLocalSearchParams } from "expo-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { ComponentRef } from "react";
import { View } from "react-native";
import type { TextInput } from "react-native";

import { useAgreedToSignIn } from "@/components/entry/entry-links";
import { LinkUnavailable, LinkWithoutForm } from "@/components/entry/link-unavailable";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Failure } from "@/components/ui/failure";
import { Field } from "@/components/ui/field";
import { Screen } from "@/components/ui/screen";
import { Text } from "@/components/ui/text";
import { accountFailureLine, passwordProblem } from "@/lib/account-form";
import { linkState } from "@/lib/link-state";
import { useConnection } from "@/session/connection";
import { useSignIn } from "@/session/sign-in";

export default function Invite() {
  const { code } = useLocalSearchParams<{ code: string }>();
  const lookup = usePlatformQuery(usePlatform().core.accounts.invites.lookup, { code });
  const [openedAt] = useState(Date.now);
  // Signing up spends the invite, so the form stays while the core reports it gone.
  const [joining, setJoining] = useState<InviteOffer | null>(null);
  const state = linkState(lookup, openedAt);
  const invite = joining ?? (state === "open" && lookup.status === "success" ? lookup.data : null);

  return (
    <Screen hasFields>
      {invite === null ? (
        <LinkWithoutForm kind="invite" state={state} lookup={lookup} />
      ) : invite.kind === "join" ? (
        <AcceptInvite code={code} invite={invite} onJoining={setJoining} />
      ) : (
        <SignInWithInvite code={code} invite={invite} onJoining={setJoining} />
      )}
    </Screen>
  );
}

interface InviteProps<Offer extends InviteOffer> {
  readonly code: string;
  readonly invite: Offer;
  /** Runs with the invite as its sign-in starts, and with null when that fails. */
  readonly onJoining: (invite: InviteOffer | null) => void;
}

/**
 * A sign-in invite: one button that signs in as the person it names, pressed already when the
 * person signed in before agreed to switch to them. It counts down to the invite's end, and an
 * invite that ran out, or that was used or revoked meanwhile, shows as expired.
 */
function SignInWithInvite({
  code,
  invite,
  onJoining,
}: InviteProps<Extract<InviteOffer, { readonly kind: "signIn" }>>) {
  const signIn = useSignIn();
  const { mediaUrl } = useConnection();
  const agreed = useAgreedToSignIn(code);
  const now = useSecondClock(true);
  const [pending, setPending] = useState(false);
  const [refused, setRefused] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const submit = async () => {
    setPending(true);
    setFailure(null);
    onJoining(invite);

    try {
      await signIn.acceptInvite({ code });
    } catch (cause) {
      onJoining(null);

      if (isFailure(cause, "Expired")) setRefused(true);
      else setFailure(accountFailureLine(cause));

      setPending(false);
    }
  };

  const submitAtOnce = useEffectEvent(() => void submit());

  useEffect(() => {
    if (agreed) submitAtOnce();
  }, [agreed]);

  if (refused || (!pending && now >= invite.expiresAt)) {
    return <LinkUnavailable kind="invite" state="expired" />;
  }

  return (
    <>
      <View className="items-center gap-3 pt-10 pb-4">
        <Avatar name={invite.username} size="large" />
        <Text variant="heading" className="text-center">
          {invite.username}
        </Text>
        <Text variant="label" tone="muted" className="text-center">
          {`${displayHost(mediaUrl)}\n${expiresInLine(invite.expiresAt, now)}`}
        </Text>
      </View>
      <Button
        label={`Sign in as ${invite.username}`}
        pending={pending ? "Signing in…" : null}
        onPress={() => void submit()}
      />
      <Failure message={failure} />
    </>
  );
}

function AcceptInvite({
  code,
  invite,
  onJoining,
}: InviteProps<Extract<InviteOffer, { readonly kind: "join" }>>) {
  const signIn = useSignIn();
  const platform = usePlatform();
  const { mediaUrl } = useConnection();
  const usernameField = useRef<ComponentRef<typeof TextInput>>(null);
  const passwordField = useRef<ComponentRef<typeof TextInput>>(null);
  const [name, setName] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const complete = name.trim() !== "" && username.trim() !== "" && password !== "";

  const submit = async () => {
    if (!complete || pending) return;

    const problem = passwordProblem(password);

    if (problem !== null) {
      setFailure(problem);

      return;
    }

    setPending(true);
    setFailure(null);
    onJoining(invite);

    try {
      await signIn.acceptInvite({ code, username: username.trim(), password });
    } catch (cause) {
      onJoining(null);
      setFailure(accountFailureLine(cause));
      setPending(false);

      return;
    }

    // The name you go by; the account works without it, so a failure here stops nothing.
    await platform.core.accounts.me.setDisplayName({ displayName: name.trim() }).catch(() => null);
  };

  return (
    <>
      <Text>{`${invite.invitedBy} invited you to ${displayHost(mediaUrl)}.`}</Text>
      <Field
        label="Your name"
        value={name}
        onChangeText={setName}
        textContentType="name"
        autoComplete="name"
        autoCapitalize="words"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => usernameField.current?.focus()}
      />
      <Field
        ref={usernameField}
        label="Username"
        value={username}
        onChangeText={setUsername}
        textContentType="username"
        autoComplete="username"
        autoCapitalize="none"
        returnKeyType="next"
        submitBehavior="submit"
        onSubmitEditing={() => passwordField.current?.focus()}
      />
      <Field
        ref={passwordField}
        label="Choose a password"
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
        label="Join"
        pending={pending ? "Joining…" : null}
        disabled={!complete}
        onPress={() => void submit()}
      />
    </>
  );
}
