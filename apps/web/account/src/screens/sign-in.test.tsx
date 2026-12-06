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
  it("holds both ways to sign in while a password sign-in runs", () => {
    expect(isDisabled(page({ kind: "idle" }), "Sign in")).toBe(false);
    expect(isDisabled(page({ kind: "idle" }), "Sign in with a phone")).toBe(false);
    expect(isDisabled(page({ kind: "submitting" }), "Sign in")).toBe(true);
    expect(isDisabled(page({ kind: "submitting" }), "Sign in with a phone")).toBe(true);
  });

  it("sends a shared device to its picker", () => {
    const html = page({ kind: "sharedDevice" });

    expect(html).toContain("This browser is a shared device.");
    expect(html).toMatch(/<a [^>]*href="\/"[^>]*>Go to the picker<\/a>/u);
  });
});
