import { describeFailure } from "@lar-media/mobile-core/failure";
import type { QueryState } from "@lar-media/sdk/react";
import { router } from "expo-router";
import { CircleAlert, Clock, Link2Off } from "lucide-react-native";

import { Button } from "@/components/ui/button";
import { CalmState } from "@/components/ui/calm-state";
import type { EntryLink } from "@/lib/entry-link";
import type { LinkState } from "@/lib/link-state";

const NAMES = {
  invite: "invite",
  reset: "reset link",
} as const satisfies Record<EntryLink["kind"], string>;

const toSignIn = () => (router.canGoBack() ? router.back() : router.replace("/sign-in"));

/** Says that the invite or reset link ran out, or was never one of this server's. */
export function LinkUnavailable({
  kind,
  state,
}: {
  readonly kind: EntryLink["kind"];
  readonly state: "expired" | "invalid";
}) {
  const expired = state === "expired";

  return (
    <CalmState
      icon={expired ? Clock : Link2Off}
      title={expired ? `This ${NAMES[kind]} no longer works` : `This ${NAMES[kind]} isn’t valid`}
      body="Ask an admin for a new one."
      actions={<Button label="Sign in" onPress={toSignIn} />}
    />
  );
}

/** What an invite or reset link's screen shows while it has no form: nothing until the core answers. */
export function LinkWithoutForm({
  kind,
  state,
  lookup,
}: {
  readonly kind: EntryLink["kind"];
  readonly state: LinkState;
  readonly lookup: QueryState<unknown>;
}) {
  if (state === "expired" || state === "invalid") {
    return <LinkUnavailable kind={kind} state={state} />;
  }

  if (lookup.status !== "error") return null;

  return (
    <CalmState
      icon={CircleAlert}
      title={`Couldn’t check this ${NAMES[kind]}`}
      body={describeFailure(lookup.error)}
      actions={<Button label="Try again" onPress={lookup.retry} />}
    />
  );
}
