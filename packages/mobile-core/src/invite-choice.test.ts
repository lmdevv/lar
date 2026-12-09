import { Expired, InvalidArgs, NotFound } from "@lar-media/contracts/errors";
import { TransportError } from "@lar-media/sdk/effect";
import type { QueryState } from "@lar-media/sdk/react";
import { describe, expect, it } from "vitest";

import { signedInChoice } from "./invite-choice";
import type { InviteOffer } from "./invite-choice";

const SIGN_IN_ALICE: InviteOffer = {
  kind: "signIn",
  username: "Alice",
  invitedBy: "owner",
  expiresAt: 60_000,
};

const JOIN: InviteOffer = { kind: "join", role: "member", invitedBy: "owner", expiresAt: 60_000 };

const answered = (data: InviteOffer, saved = false): QueryState<InviteOffer> =>
  saved ? { status: "success", data, saved: true } : { status: "success", data };

const refused = (
  error: Extract<QueryState<InviteOffer>, { status: "error" }>["error"],
): QueryState<InviteOffer> => ({ status: "error", error, retry: () => undefined });

describe("signedInChoice", () => {
  it("handles switch, same user (case-insensitive), loading, saved, and failure states", () => {
    expect(signedInChoice("ada", answered(SIGN_IN_ALICE))).toEqual({ kind: "switch", to: "Alice" });
    expect(signedInChoice("ada", answered(JOIN))).toEqual({ kind: "switch", to: null });
    expect(signedInChoice("alice", answered(SIGN_IN_ALICE))).toEqual({ kind: "same" });
    expect(signedInChoice("ada", { status: "loading" })).toEqual({ kind: "wait" });
    expect(signedInChoice("ada", answered(SIGN_IN_ALICE, true))).toEqual({ kind: "wait" });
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

    const cause = new TransportError({
      operation: "core.accounts.invites.lookup",
      message: "offline",
      cause: null,
    });

    expect(signedInChoice("ada", refused(cause))).toEqual({ kind: "failed", cause });
  });
});
