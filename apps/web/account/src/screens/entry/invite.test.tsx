import { describe, expect, it } from "vitest";

import { isDisabled, renderPage } from "./render";
import { inviteAppLinks } from "./app-links";
import { InviteView } from "./invite";
import type { Invite, SignedInHere } from "./invite";
import { MissingLink } from "./link-page";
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
  submitting = false,
  here: SignedInHere = NOBODY,
  apps: ReturnType<typeof inviteAppLinks> | null = null,
): string =>
  renderPage(
    <InviteView
      state={state}
      form={submitting ? { ...form, submission: { kind: "submitting" } } : form}
      here={here}
      apps={apps}
      onSignIn={() => undefined}
    />,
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
  it("shows who invited and the role, then asks for a new account", () => {
    const html = page(OPEN);

    expect(html).toContain("ana invited you");
    expect(html).toContain("joins as admin");
    expect(html).toContain('autoComplete="new-password"');
    expect(isDisabled(html, "Create account")).toBe(false);
  });

  it("disables joining while it signs the new person in", () => {
    expect(isDisabled(page(OPEN, true), "Create account")).toBe(true);
  });

  it("offers a sign-in invite's person one button and no fields, and says it works once", () => {
    const html = page(SIGN_IN);

    expect(html).toContain("ana sent you a sign-in link");
    expect(text(html)).toContain("Sign in as bo.");
    expect(text(html)).toMatch(/works once · expires \d{1,2}:\d{2}/u);
    expect(html).not.toContain('name="password"');
    expect(isDisabled(html, "Sign in as bo")).toBe(false);
    expect(isDisabled(page(SIGN_IN, true), "Sign in as bo")).toBe(true);
  });

  it("asks before a sign-in invite signs out someone else signed in here", () => {
    const asking = text(page(SIGN_IN, false, ALICE));

    expect(asking).toContain("Sign in as bo? This signs Alice out of this browser.");
    expect(isDisabled(page(SIGN_IN, false, ALICE), "Sign in as bo")).toBe(false);

    const unnamed = text(page(SIGN_IN, false, { kind: "someone", username: null, name: null }));

    expect(unnamed).toContain("This signs out whoever is signed in on this browser.");
  });

  it("signs the same person in again without asking", () => {
    const html = text(page(SIGN_IN, false, { kind: "someone", username: "Bo", name: "Bo B." }));

    expect(html).toContain("Sign in as bo.");
    expect(html).not.toContain("out of this browser");
  });

  it("says a new account signs out whoever is signed in here", () => {
    expect(text(page(OPEN, false, ALICE))).toContain(
      "You're invited. This signs Alice out of this browser.",
    );
    expect(text(page(OPEN))).not.toContain("out of this browser");
  });

  it("offers the Movies, Music, and Photos apps on an iPhone or iPad, for either kind of invite", () => {
    const apps = inviteAppLinks("https://lar.home", "mi_abc.xyz");

    for (const state of [OPEN, SIGN_IN]) {
      const html = page(state, false, NOBODY, apps);

      expect(html).toContain(`href="${apps.movies.replaceAll("&", "&amp;")}"`);
      expect(html).toContain(`href="${apps.music}"`);
      expect(html).toContain(`href="${apps.photos}"`);
      expect(html).toContain('aria-label="Open in Movies"');
      expect(html).toContain('aria-label="Open in Music"');
      expect(html).toContain('aria-label="Open in Photos"');
    }

    expect(page(SIGN_IN)).not.toContain("Open in Movies");
  });

  it("says when the invite no longer works and offers a sign-in", () => {
    const html = page({ kind: "ended" });

    expect(html).toContain("This invite no longer works.");
    expect(html).not.toContain("Create account");
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*>I already have an account<\/a>/u);
  });

  it("offers a retry when the server does not answer", () => {
    expect(page({ kind: "unreachable", retry: () => undefined })).toContain(
      "Can&#x27;t reach the server.",
    );
  });

  it("shows a blank page while looking the invite up", () => {
    expect(page({ kind: "loading" })).toContain('aria-busy="true"');
  });

  it("asks for the link again on a page that no longer holds it", () => {
    const html = renderPage(<MissingLink />);

    expect(html).toContain("Open your link again.");
    expect(html).not.toContain("no longer works");
  });
});
