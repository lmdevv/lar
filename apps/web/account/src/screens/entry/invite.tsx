import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { Match } from "effect";

import { PRODUCTS, ProductCube } from "@/components/products";
import type { Product } from "@/components/products";
import { BlankPage, UnreachableScreen } from "@/screens/states";

import type { InviteAppLinks } from "./app-links";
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
 * Who is signed in on this browser while an invite shows: nobody, or someone, by username and the
 * name they go by once the core says who.
 */
export type SignedInHere =
  | { readonly kind: "nobody" }
  | { readonly kind: "someone"; readonly username: string | null; readonly name: string | null };

/**
 * Who accepting `invite` signs out of this browser, which holds one sign-in: nobody, or whoever is
 * signed in here unless the invite signs that same person in again.
 */
const signsOut = (invite: Invite, here: SignedInHere): string | undefined => {
  if (here.kind === "nobody") return undefined;

  if (invite.kind === "signIn" && here.username?.toLowerCase() === invite.username.toLowerCase()) {
    return undefined;
  }

  return here.name === null
    ? "This signs out whoever is signed in on this browser."
    : `This signs ${here.name} out of this browser.`;
};

const APP_OF = {
  "/movies": "movies",
  "/music": "music",
} as const satisfies Record<Product["href"], keyof InviteAppLinks>;

/** Opens the invite in the Movies or Music app instead, on an iPhone or iPad. */
function OpenInApps({ apps }: { readonly apps: InviteAppLinks }) {
  return (
    <nav aria-label="Open in an app" className="flex flex-col gap-3 border-t border-hairline pt-6">
      <p className="text-label/label text-text-muted">Or open in</p>
      <div className="flex gap-3">
        {PRODUCTS.map((product) => (
          <a
            key={product.href}
            href={apps[APP_OF[product.href]]}
            aria-label={`Open in ${product.label}`}
            className={buttonVariants({ variant: "subtle", size: "lg", className: "flex-1" })}
          >
            <ProductCube product={product} />
            {product.label}
          </a>
        ))}
      </div>
    </nav>
  );
}

/**
 * The invite page: who invited and as what, then a username and password to join with; or, for a
 * sign-in invite, whom it signs in, until when, and one button that does. Either way it says who
 * else it signs out of this browser, and on an iPhone or iPad offers the Lar apps.
 */
export function InviteView({
  state,
  form,
  here,
  apps,
  onSignIn,
}: {
  readonly state: LinkState<Invite>;
  readonly form: LinkForm;
  readonly here: SignedInHere;
  /** The apps' links to this invite, on a phone that has the apps; null elsewhere. */
  readonly apps: InviteAppLinks | null;
  readonly onSignIn: () => void;
}) {
  return Match.value(state).pipe(
    Match.discriminatorsExhaustive("kind")({
      loading: () => <BlankPage />,
      unreachable: ({ retry }) => <UnreachableScreen retry={retry} />,
      ended: () => (
        <EndedLink title="This invite no longer works." next="Ask whoever sent it for a new one." />
      ),
      open: ({ link }) => {
        const switching = signsOut(link, here);
        const inApps = apps === null ? null : <OpenInApps apps={apps} />;

        return link.kind === "join" ? (
          <OpenLink
            heading={`${link.invitedBy} invited you`}
            facts={`joins as ${link.role}`}
            expiresAt={link.expiresAt}
            title="You're invited."
            lede={switching}
            fields="newAccount"
            submitLabel="Create account"
            form={form}
          >
            {inApps}
          </OpenLink>
        ) : (
          <OpenLink
            heading={`${link.invitedBy} sent you a sign-in link`}
            facts="works once"
            expiresAt={link.expiresAt}
            expiry="time"
            title={`Sign in as ${link.username}${switching === undefined ? "." : "?"}`}
            lede={switching}
            fields="none"
            submitLabel={`Sign in as ${link.username}`}
            form={{ ...form, onSubmit: onSignIn }}
          >
            {inApps}
          </OpenLink>
        );
      },
    }),
  );
}
