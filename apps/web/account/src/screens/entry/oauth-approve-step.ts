import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";

import type { Lookup } from "./lookup";
import type { Answer, OAuthApproveStep, PendingOAuth } from "./oauth-approve";

/** What the core says about an MCP OAuth authorization request. */
export interface OAuthLookup {
  readonly requestId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly redirectOrigin: string;
  readonly resource: string;
  readonly door: "household" | "guest";
  readonly requestedScopes: ReadonlyArray<string>;
  readonly state: "pending" | "approved" | "denied" | "consumed" | "expired";
  readonly expiresAt: number;
  readonly internetAvailable: boolean;
}

/** The completed user decision and callback URL to return to. */
export interface OAuthDecision {
  readonly kind: "approved" | "denied";
  readonly clientName: string;
  readonly redirectUrl: string;
}

/** Everything that decides the step of the OAuth approval page. */
export interface OAuthApproveInputs {
  readonly requestId: string | undefined;
  readonly lookup: Lookup<OAuthLookup>;
  readonly decision: OAuthDecision | null;
  readonly answer: Answer;
  readonly me: { readonly username: string; readonly scopes: ReadonlyArray<string> };
}

const ENDED: Record<
  OAuthLookup["state"],
  { readonly title: string; readonly message: string } | null
> = {
  pending: null,
  expired: {
    title: "This request has expired.",
    message: "Start the connection again from your MCP client.",
  },
  denied: {
    title: "This request was already denied.",
    message: "Start the connection again from your MCP client if you still want to connect it.",
  },
  approved: {
    title: "This request was already used.",
    message: "Start the connection again from your MCP client to connect another session.",
  },
  consumed: {
    title: "This request was already used.",
    message: "Start the connection again from your MCP client to connect another session.",
  },
};

/**
 * Pure state machine for the MCP OAuth approval page. Keeps the pending form mounted while an
 * approve/deny call is in flight, even if the live query observes the transition first.
 */
export const oauthApproveStep = (inputs: OAuthApproveInputs): OAuthApproveStep => {
  const { requestId, lookup, decision, answer, me } = inputs;

  if (decision !== null) {
    return {
      kind: "returning",
      outcome: decision.kind,
      clientName: decision.clientName,
      redirectUrl: decision.redirectUrl,
    };
  }

  if (requestId === undefined || requestId.trim() === "") {
    return {
      kind: "invalid",
      title: "Missing authorization request.",
      message: "Start the connection from your MCP client rather than opening this page directly.",
    };
  }

  if (lookup.status === "loading") return { kind: "checking" };

  if (lookup.status === "error") {
    if (isFailure(lookup.error, "NotFound")) {
      return {
        kind: "invalid",
        title: "That authorization request wasn't found.",
        message: "It may have expired or been cleared. Start again from your MCP client.",
      };
    }

    return { kind: "unreachable", message: describeFailure(lookup.error) };
  }

  const busy = answer.kind === "approving" || answer.kind === "denying";
  const ended = busy ? null : ENDED[lookup.data.state];

  if (ended !== null) {
    return { kind: "invalid", title: ended.title, message: ended.message };
  }

  const pending: PendingOAuth = {
    requestId: lookup.data.requestId,
    clientName: lookup.data.clientName,
    redirectUri: lookup.data.redirectUri,
    redirectOrigin: lookup.data.redirectOrigin,
    resource: lookup.data.resource,
    door: lookup.data.door,
    requestedScopes: lookup.data.requestedScopes,
    internetAvailable: lookup.data.internetAvailable,
    username: me.username,
  };

  return { kind: "decide", request: pending, answer };
};
