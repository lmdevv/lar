import { describe, expect, it } from "vitest";

import { isDisabled, renderPage } from "./entry/render";
import type { Submission } from "./entry/submission";
import { SignInView } from "./sign-in";

const noop = () => undefined;

const page = (submission: Submission): string =>
  renderPage(
    <SignInView
      username="ana"
      password="hunter22"
      submission={submission}
      onUsernameChange={noop}
      onPasswordChange={noop}
      onSubmit={noop}
      onPhone={noop}
    />,
  );

describe("SignInView", () => {
  it("asks for the username and the current password", () => {
    const html = page({ kind: "idle" });

    expect(html).toContain('autoComplete="username"');
    expect(html).toContain('autoComplete="current-password"');
  });

  it("holds both ways to sign in while a password sign-in runs", () => {
    expect(isDisabled(page({ kind: "idle" }), "Sign in")).toBe(false);
    expect(isDisabled(page({ kind: "idle" }), "Sign in with a phone")).toBe(false);
    expect(isDisabled(page({ kind: "submitting" }), "Sign in")).toBe(true);
    expect(isDisabled(page({ kind: "submitting" }), "Sign in with a phone")).toBe(true);
  });

  it("shows a failure under the fields", () => {
    expect(page({ kind: "failed", message: "Wrong username or password." })).toContain(
      "Wrong username or password.",
    );
  });

  it("sends a shared device to its picker", () => {
    expect(page({ kind: "sharedDevice" })).toMatch(/<a [^>]*href="\/"[^>]*>Go to the picker<\/a>/u);
  });
});
