import { waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { inviteStep } from "./invite-step";
import type { InviteProgress, InviteStep } from "./invite-step";
import type { Me } from "./me";
import type { SettledPhase } from "./session-phase";

const ME: Me = {
  userId: Brand.nominal<Me["userId"]>()("user-1"),
  username: "ada",
  displayName: null,
  role: "member",
  sessionId: Brand.nominal<Me["sessionId"]>()("session-1"),
  kind: "password",
  scopes: ["account"],
  device: null,
  internet: false,
};

const SAVED: SettledPhase = { kind: "ready", me: ME, saved: true };

const SIGNED_IN: SettledPhase = { kind: "ready", me: ME, saved: false };

const SIGNED_OUT: SettledPhase = { kind: "signedOut", person: null };

const NO_OWNER: SettledPhase = { kind: "createOwner" };

/**
 * A moment of a launch: the settled phase on screen (null before the server first answers), the
 * invite's `LINK_WAIT_MS` running out, another invite link opening, or the signed-in person
 * agreeing to sign out for the invite.
 */
type Moment =
  | { readonly phase: SettledPhase | null }
  | { readonly waitedOut: true }
  | { readonly opened: string }
  | { readonly agreed: true };

const on = (phase: SettledPhase | null): Moment => ({ phase });

const WAITED_OUT: Moment = { waitedOut: true };

const opened = (link: string): Moment => ({ opened: link });

const AGREED: Moment = { agreed: true };

/**
 * The steps a pending invite takes through `moments`, starting as link `a`, keeping what
 * `useSettleInvite` keeps: the wait for the link on show (`waitFor`), that the person was told,
 * that they agreed to sign out for it, and that the join screen showed it.
 */
const stepsThrough = (moments: ReadonlyArray<Moment>): ReadonlyArray<string> => {
  const steps: Array<string> = [];
  let link = "a";
  let phase: SettledPhase | null = null;
  let kept: LinkWait<string> | null = null;
  let joining: string | null = null;
  let switching: string | null = null;

  for (const moment of moments) {
    if ("phase" in moment) phase = moment.phase;

    if ("opened" in moment) link = moment.opened;

    if ("waitedOut" in moment) kept = { ...waitFor(kept, link), waitedOut: true };

    if ("agreed" in moment) switching = link;

    const wait: LinkWait<string> = waitFor(kept, link);

    const progress: InviteProgress =
      joining === link ? "joining" : switching === link ? "switching" : "new";

    const step: InviteStep = inviteStep(phase, wait, progress);

    if (step === "tell") kept = { ...wait, told: true };

    if (step === "join") joining = link;

    steps.push(`${link}:${step}`);
  }

  return steps;
};

describe("a pending invite", () => {
  it("waits through a saved answer, then asks the person the server says is signed in", () => {
    expect(stepsThrough([on(SAVED), on(SIGNED_IN)])).toEqual(["a:wait", "a:signedIn"]);
  });

  it("waits through a saved answer, then shows on the join screen once the server signs out", () => {
    // A refused session leaves the saved phase on screen until the SDK has signed out.
    expect(stepsThrough([on(SAVED), on(SAVED), on(SIGNED_OUT), on(SIGNED_IN)])).toEqual([
      "a:wait",
      "a:wait",
      "a:join",
      "a:joined",
    ]);
  });

  it("tells the person once when the server stays silent, and keeps waiting", () => {
    expect(stepsThrough([on(SAVED), WAITED_OUT, on(SAVED)])).toEqual([
      "a:wait",
      "a:tell",
      "a:wait",
    ]);
  });

  it("opens the join screen when the server signs out after the person was told", () => {
    expect(stepsThrough([on(SAVED), WAITED_OUT, on(SAVED), on(SIGNED_OUT)])).toEqual([
      "a:wait",
      "a:tell",
      "a:wait",
      "a:join",
    ]);
  });

  it("asks the signed-in person when the server answers after they were told", () => {
    expect(stepsThrough([on(SAVED), WAITED_OUT, on(SIGNED_IN)])).toEqual([
      "a:wait",
      "a:tell",
      "a:signedIn",
    ]);
  });

  it("lets a second link replace the waiting one, with a wait of its own", () => {
    expect(stepsThrough([on(SAVED), WAITED_OUT, opened("b"), WAITED_OUT, on(SIGNED_OUT)])).toEqual([
      "a:wait",
      "a:tell",
      "b:wait",
      "b:tell",
      "b:join",
    ]);
  });

  it("signs out for an invite the signed-in person agreed to, then joins with it", () => {
    expect(
      stepsThrough([on(SIGNED_IN), AGREED, on(SIGNED_IN), on(SIGNED_OUT), on(SIGNED_IN)]),
    ).toEqual(["a:signedIn", "a:signingOut", "a:signingOut", "a:join", "a:joined"]);
  });

  it("asks again about a link that replaces one the person agreed to", () => {
    expect(stepsThrough([on(SIGNED_IN), AGREED, opened("b")])).toEqual([
      "a:signedIn",
      "a:signingOut",
      "b:signedIn",
    ]);
  });

  it("refuses an invite on a server that has no owner yet", () => {
    expect(stepsThrough([on(NO_OWNER)])).toEqual(["a:noOwner"]);
  });

  it("decides the same way with no saved answer", () => {
    expect(stepsThrough([on(null), on(SIGNED_IN)])).toEqual(["a:wait", "a:signedIn"]);
    expect(stepsThrough([on(null), on(SIGNED_OUT)])).toEqual(["a:wait", "a:join"]);
    expect(stepsThrough([on(null), WAITED_OUT])).toEqual(["a:wait", "a:tell"]);
  });
});
