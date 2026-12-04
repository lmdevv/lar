import { Expired, InvalidArgs, NotFound } from "@lar-media/contracts/errors";
import { waitFor } from "@lar-media/mobile-core/link-wait";
import type { LinkWait } from "@lar-media/mobile-core/link-wait";
import { TransportError } from "@lar-media/sdk/effect";
import type { QueryState } from "@lar-media/sdk/react";
import { Brand } from "effect";
import { describe, expect, it } from "vitest";

import { inviteStep, signedInChoice } from "./invite-step";
import type { InviteOffer, InviteProgress, InviteStep } from "./invite-step";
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

const answered = (offer: InviteOffer, saved?: true): QueryState<InviteOffer> =>
  saved === undefined
    ? { status: "success", data: offer }
    : { status: "success", data: offer, saved };

const refused = (error: Extract<QueryState<InviteOffer>, { status: "error" }>["error"]) =>
  ({ status: "error", error, retry: () => undefined }) satisfies QueryState<InviteOffer>;

const SIGN_IN_ALICE: InviteOffer = {
  kind: "signIn",
  username: "Alice",
  invitedBy: "ada",
  expiresAt: 900_000,
};

const JOIN: InviteOffer = { kind: "join", role: "member", invitedBy: "ada", expiresAt: 900_000 };

describe("what a signed-in person is asked about an invite", () => {
  it("offers to switch to the person a sign-in invite names", () => {
    expect(signedInChoice("ada", answered(SIGN_IN_ALICE))).toEqual({
      kind: "switch",
      to: "Alice",
    });
  });

  it("offers to switch to someone new for a join invite", () => {
    expect(signedInChoice("ada", answered(JOIN))).toEqual({ kind: "switch", to: null });
  });

  it("says the person is already signed in, whatever the username's case", () => {
    expect(signedInChoice("alice", answered(SIGN_IN_ALICE))).toEqual({ kind: "same" });
  });

  it("waits for the server's answer rather than a saved one", () => {
    expect(signedInChoice("ada", { status: "loading" })).toEqual({ kind: "wait" });
    expect(signedInChoice("ada", answered(SIGN_IN_ALICE, true))).toEqual({ kind: "wait" });
  });

  it("tells an invite that ran out or was used from a code that never was one", () => {
    expect(signedInChoice("ada", refused(new Expired({ message: "gone" })))).toEqual({
      kind: "ended",
      expired: true,
    });
    expect(signedInChoice("ada", refused(new NotFound({ message: "none" })))).toEqual({
      kind: "ended",
      expired: false,
    });
    expect(signedInChoice("ada", refused(new InvalidArgs({ message: "bad" })))).toEqual({
      kind: "ended",
      expired: false,
    });
  });

  it("passes on any other failure", () => {
    const cause = new TransportError({
      operation: "core.accounts.invites.lookup",
      message: "offline",
      cause: null,
    });

    expect(signedInChoice("ada", refused(cause))).toEqual({ kind: "failed", cause });
  });
});
