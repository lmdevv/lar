import { Match } from "effect";

import { BlankPage, UnreachableScreen } from "@/screens/states";

import { EndedLink, OpenLink } from "./link-page";
import type { LinkForm, LinkState } from "./link-page";

/** What an open invite offers: a new account with a role, or a sign-in as someone. */
export type Invite =
  | {
      readonly kind: "join";
      readonly invitedBy: string;
      readonly role: "admin" | "member";
      readonly expiresAt: number;
    }
  | {
      readonly kind: "signIn";
      readonly invitedBy: string;
      readonly username: string;
      readonly expiresAt: number;
    };

/**
 * The invite page: who invited and as what, then a username and password to join with; or, for a
 * sign-in invite, whom it signs in and one button that does.
 */
export function InviteView({
  state,
  form,
  onSignIn,
}: {
  readonly state: LinkState<Invite>;
  readonly form: LinkForm;
  readonly onSignIn: () => void;
}) {
  return Match.value(state).pipe(
    Match.discriminatorsExhaustive("kind")({
      loading: () => <BlankPage />,
      unreachable: ({ retry }) => <UnreachableScreen retry={retry} />,
      ended: () => (
        <EndedLink title="This invite no longer works." next="Ask whoever sent it for a new one." />
      ),
      open: ({ link }) =>
        link.kind === "join" ? (
          <OpenLink
            heading={`${link.invitedBy} invited you`}
            facts={`joins as ${link.role}`}
            expiresAt={link.expiresAt}
            title="You're invited."
            fields="newAccount"
            submitLabel="Create account"
            form={form}
          />
        ) : (
          <OpenLink
            heading={`${link.invitedBy} sent you a sign-in link`}
            facts={`signs in as ${link.username}`}
            expiresAt={link.expiresAt}
            title={`Sign in as ${link.username}.`}
            fields="none"
            submitLabel={`Sign in as ${link.username}`}
            form={{ ...form, onSubmit: onSignIn }}
          />
        ),
    }),
  );
}
