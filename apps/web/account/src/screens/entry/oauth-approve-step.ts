import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";

import { isAnswerBusy } from "./device";
import type { Answer } from "./device";
import type { Lookup } from "./lookup";
import type { OAuthApproveStep, OAuthRequest } from "./oauth-approve";

/** What the core says about an MCP OAuth authorization request. */
export interface OAuthLookup extends OAuthRequest {
  readonly state: "pending" | "approved" | "denied" | "consumed" | "expired";
}

/** What an approve or deny decision on the OAuth approval page is doing. */
export type OAuthAnswer =
  | Answer
  | {
      readonly kind: "returning";
      readonly outcome: "approved" | "denied";
      readonly clientName: string;
      readonly redirectUrl: string;
    };

/** Everything that decides the step of the OAuth approval page. */
export interface OAuthApproveInputs {
  readonly requestId: string | undefined;
  readonly lookup: Lookup<OAuthLookup>;
  readonly answer: OAuthAnswer;
  readonly username: string;
}

const USED = {
  title: "This request was already used.",
  message: "Start the connection again from your MCP client to connect another session.",
} as const;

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
  approved: USED,
  consumed: USED,
};

/**
 * Pure state machine for the MCP OAuth approval page. Keeps the pending form mounted while an
 * approve or deny call is in flight, even if the live query observes the transition first.
 */
export const oauthApproveStep = (inputs: OAuthApproveInputs): OAuthApproveStep => {
  const { requestId, lookup, answer, username } = inputs;

  if (answer.kind === "returning") return answer;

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

  const ended = isAnswerBusy(answer) ? null : ENDED[lookup.data.state];

  if (ended !== null) {
    return { kind: "invalid", title: ended.title, message: ended.message };
  }

  return { kind: "decide", request: lookup.data, username, answer };
};
