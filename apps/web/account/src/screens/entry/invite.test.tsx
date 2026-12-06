import { describe, expect, it } from "vitest";

import { isDisabled, renderPage } from "./render";
import { inviteAppLinks } from "./app-links";
import { InviteView } from "./invite";
import type { Invite, SignedInHere } from "./invite";
import type { LinkForm, LinkState } from "./link-page";

const form: LinkForm = {
  username: "",
  password: "",
  submission: { kind: "idle" },
  onUsernameChange: () => undefined,
  onPasswordChange: () => undefined,
  onSubmit: () => undefined,
};

const NOBODY: SignedInHere = { kind: "nobody" };

const page = (
  state: LinkState<Invite>,
  here: SignedInHere = NOBODY,
  apps: ReturnType<typeof inviteAppLinks> | null = null,
): string =>
  renderPage(
    <InviteView state={state} form={form} here={here} apps={apps} onSignIn={() => undefined} />,
  );

/** The page's text as a person reads it. */
const text = (html: string): string =>
  html
    .replaceAll(/<[^>]+>/gu, " ")
    .replaceAll("&#x27;", "'")
    .replaceAll(/\s+/gu, " ");

const ALICE: SignedInHere = { kind: "someone", username: "alice", name: "Alice" };

const OPEN: LinkState<Invite> = {
  kind: "open",
  link: { kind: "join", invitedBy: "ana", role: "admin", expiresAt: Date.UTC(2026, 10, 20, 12) },
};

const SIGN_IN: LinkState<Invite> = {
  kind: "open",
  link: { kind: "signIn", invitedBy: "ana", username: "bo", expiresAt: Date.UTC(2026, 10, 20, 12) },
};

describe("InviteView", () => {
  it("asks before a sign-in invite signs out someone else signed in here", () => {
    const asking = text(page(SIGN_IN, ALICE));

    expect(asking).toContain("Sign in as bo? This signs Alice out of this browser.");
    expect(isDisabled(page(SIGN_IN, ALICE), "Sign in as bo")).toBe(false);

    const unnamed = text(page(SIGN_IN, { kind: "someone", username: null, name: null }));

    expect(unnamed).toContain("This signs out whoever is signed in on this browser.");
  });

  it("signs the same person in again without asking", () => {
    const html = text(page(SIGN_IN, { kind: "someone", username: "Bo", name: "Bo B." }));

    expect(html).toContain("Sign in as bo.");
    expect(html).not.toContain("out of this browser");
  });

  it("says a new account signs out whoever is signed in here", () => {
    expect(text(page(OPEN, ALICE))).toContain(
      "You're invited. This signs Alice out of this browser.",
    );
    expect(text(page(OPEN))).not.toContain("out of this browser");
  });

  it("offers the Movies and Music apps on an iPhone or iPad, for either kind of invite", () => {
    const apps = inviteAppLinks("https://lar.home", "mi_abc.xyz");

    for (const state of [OPEN, SIGN_IN]) {
      const html = page(state, NOBODY, apps);

      expect(html).toContain(`href="${apps.movies.replaceAll("&", "&amp;")}"`);
      expect(html).toContain(`href="${apps.music}"`);
      expect(html).toContain('aria-label="Open in Movies"');
      expect(html).toContain('aria-label="Open in Music"');
    }

    expect(page(SIGN_IN)).not.toContain("Open in Movies");
  });
});
