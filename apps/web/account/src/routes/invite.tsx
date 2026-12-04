import { usePlatform, usePlatformQuery, usePlatformStatus } from "@lar-media/sdk/react";
import { isRenewing } from "@lar-media/ui/lib/session-identity";
import { createFileRoute } from "@tanstack/react-router";

import { MEDIA_BASE_URL } from "@/env";
import { inviteAppLinks, onIphoneOrIpad } from "@/screens/entry/app-links";
import { InviteView } from "@/screens/entry/invite";
import type { SignedInHere } from "@/screens/entry/invite";
import { MissingLink } from "@/screens/entry/link-page";
import { useLinkPage } from "@/screens/entry/use-link-page";
import { useAccountActions } from "@/session/account";
import { linkSecretFor } from "@/session/link-secret";
import { nameOf } from "@/session/me";

export const Route = createFileRoute("/invite")({
  staticData: { need: "public" },
  head: () => ({ meta: [{ title: "Join · Lar" }] }),
  component: InvitePage,
});

const LINES = { Expired: "This invite no longer works. Ask whoever sent it for a new one." };

const NOBODY: SignedInHere = { kind: "nobody" };

function InvitePage() {
  const code = linkSecretFor(Route.useRouteContext().linkSecret, "/invite");

  return code === "" ? <MissingLink /> : <InviteLink code={code} />;
}

/** Who is signed in on this browser, or null while the session or its person is still read. */
const useSignedInHere = (): SignedInHere | null => {
  const platform = usePlatform();
  const status = usePlatformStatus();

  const me = usePlatformQuery(
    platform.core.auth.sessions.current,
    ...(status === "signedIn" ? [] : (["skip"] as const)),
  );

  if (status === "signedOut") return NOBODY;

  if (status === "loading" || me.status === "loading") return null;

  if (me.status === "error") {
    return isRenewing(me.error) ? null : { kind: "someone", username: null, name: null };
  }

  return { kind: "someone", username: me.data.username, name: nameOf(me.data) };
};

function InviteLink({ code }: { readonly code: string }) {
  const platform = usePlatform();
  const { signIn } = useAccountActions();
  const lookup = usePlatformQuery(platform.core.accounts.invites.lookup, { code });
  const here = useSignedInHere();

  const { state, form, submitWithoutForm } = useLinkPage(lookup, LINES, ({ username, password }) =>
    signIn({ kind: "invite", code, username, password }),
  );

  // The page says whom accepting signs out, so it waits to know who is signed in here, except
  // while its own sign-in runs and changes that person.
  const checking = here === null && form.submission.kind !== "submitting";

  return (
    <InviteView
      state={checking ? { kind: "loading" } : state}
      form={form}
      here={here ?? NOBODY}
      apps={onIphoneOrIpad(navigator) ? inviteAppLinks(MEDIA_BASE_URL, code) : null}
      onSignIn={() => submitWithoutForm(() => signIn({ kind: "invite", code }))}
    />
  );
}
