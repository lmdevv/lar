import { waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { inviteStep } from "./invite-step";
import type { InviteStep } from "./invite-step";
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
};

const SAVED: SettledPhase = { kind: "ready", me: ME, saved: true };

const SIGNED_IN: SettledPhase = { kind: "ready", me: ME, saved: false };

const SIGNED_OUT: SettledPhase = { kind: "signedOut", person: null };

/**
 * A moment of a launch: the settled phase on screen (null before the server first answers), the
 * invite's `LINK_WAIT_MS` running out, or another invite link opening.
 */
type Moment =
  | { readonly phase: SettledPhase | null }
  | { readonly waitedOut: true }
  | { readonly opened: string };

const on = (phase: SettledPhase | null): Moment => ({ phase });

const WAITED_OUT: Moment = { waitedOut: true };

const opened = (link: string): Moment => ({ opened: link });

/**
 * The steps a pending invite takes through `moments`, starting as link `a`, keeping what
 * `useSettleInvite` keeps: the wait for the link on show (`waitFor`), that the person was told,
 * and that the join screen showed it.
 */
const stepsThrough = (moments: ReadonlyArray<Moment>): ReadonlyArray<string> => {
  const steps: Array<string> = [];
  let link = "a";
  let phase: SettledPhase | null = null;
  let kept: LinkWait<string> | null = null;
  let joining: string | null = null;

  for (const moment of moments) {
    if ("phase" in moment) phase = moment.phase;

    if ("opened" in moment) link = moment.opened;

    if ("waitedOut" in moment) kept = { ...waitFor(kept, link), waitedOut: true };

    const wait: LinkWait<string> = waitFor(kept, link);
    const step: InviteStep = inviteStep(phase, wait, joining === link);

    if (step === "tell") kept = { ...wait, told: true };

    if (step === "join") joining = link;

    steps.push(`${link}:${step}`);
  }

  return steps;
};

describe("a pending invite", () => {
  it("waits through a saved answer, then is dropped as already signed in by the server's", () => {
    expect(stepsThrough([on(SAVED), on(SIGNED_IN)])).toEqual(["a:wait", "a:alreadySignedIn"]);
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

  it("says already signed in when the server answers after the person was told", () => {
    expect(stepsThrough([on(SAVED), WAITED_OUT, on(SIGNED_IN)])).toEqual([
      "a:wait",
      "a:tell",
      "a:alreadySignedIn",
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

  it("decides the same way with no saved answer", () => {
    expect(stepsThrough([on(null), on(SIGNED_IN)])).toEqual(["a:wait", "a:alreadySignedIn"]);
    expect(stepsThrough([on(null), on(SIGNED_OUT)])).toEqual(["a:wait", "a:join"]);
    expect(stepsThrough([on(null), WAITED_OUT])).toEqual(["a:wait", "a:tell"]);
  });
});
