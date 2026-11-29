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
 * The steps a pending invite takes through the settled phases of a launch, null before the server
 * first answers, keeping track of the join screen as `useSettleInvite` does.
 */
const stepsThrough = (
  moments: ReadonlyArray<readonly [SettledPhase | null, waitedOut: boolean]>,
): ReadonlyArray<InviteStep> => {
  const steps: Array<InviteStep> = [];
  let joining = false;

  for (const [phase, waitedOut] of moments) {
    const step = inviteStep(phase, waitedOut, joining);

    joining ||= step === "join";
    steps.push(step);
  }

  return steps;
};

describe("a pending invite", () => {
  it("waits through a saved answer, then is dropped as already signed in by the server's", () => {
    expect(
      stepsThrough([
        [SAVED, false],
        [SIGNED_IN, false],
      ]),
    ).toEqual(["wait", "alreadySignedIn"]);
  });

  it("waits through a saved answer, then shows on the join screen once the server signs out", () => {
    // A refused session leaves the saved phase on screen until the SDK has signed out.
    expect(
      stepsThrough([
        [SAVED, false],
        [SAVED, false],
        [SIGNED_OUT, false],
        [SIGNED_IN, false],
      ]),
    ).toEqual(["wait", "wait", "join", "joined"]);
  });

  it("gives up on a silent server only once it has waited its time", () => {
    expect(
      stepsThrough([
        [SAVED, false],
        [SAVED, true],
      ]),
    ).toEqual(["wait", "unanswered"]);
  });

  it("decides the same way with no saved answer", () => {
    expect(
      stepsThrough([
        [null, false],
        [SIGNED_IN, false],
      ]),
    ).toEqual(["wait", "alreadySignedIn"]);
    expect(
      stepsThrough([
        [null, false],
        [SIGNED_OUT, false],
      ]),
    ).toEqual(["wait", "join"]);
    expect(
      stepsThrough([
        [null, false],
        [null, true],
      ]),
    ).toEqual(["wait", "unanswered"]);
  });

  it("follows the server's answer however long it waited", () => {
    expect(stepsThrough([[SIGNED_IN, true]])).toEqual(["alreadySignedIn"]);
    expect(stepsThrough([[SIGNED_OUT, true]])).toEqual(["join"]);
  });
});
