import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";
import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { useState } from "react";

import { PageHeader } from "@/components/page-header";
import { SettingsFrame } from "@/components/shell";
import { OAuthApproveView } from "@/screens/entry/oauth-approve";
import type { Answer, ApprovalSelection } from "@/screens/entry/oauth-approve";
import { oauthApproveStep } from "@/screens/entry/oauth-approve-step";
import type { OAuthDecision } from "@/screens/entry/oauth-approve-step";
import { isKeyScope } from "@/screens/people/credentials";
import { useMe } from "@/session/me";

const OAuthApproveSearch = Schema.Struct({ request: Schema.optionalKey(Schema.String) });

export const Route = createFileRoute("/oauth/approve")({
  staticData: { need: "account" },
  validateSearch: Schema.toStandardSchemaV1(OAuthApproveSearch),
  head: () => ({ meta: [{ title: "Approve MCP access · Lar" }] }),
  component: OAuthApprovePage,
});

const IDLE: Answer = { kind: "idle" };

function OAuthApprovePage() {
  const { request } = Route.useSearch();

  return (
    <SettingsFrame>
      <PageHeader title="Approve MCP access" />
      <OAuthApproval key={request ?? ""} requestId={request} />
    </SettingsFrame>
  );
}

function OAuthApproval({ requestId }: { readonly requestId: string | undefined }) {
  const me = useMe();
  const oauth = usePlatform().core.auth.oauth;
  const [answer, setAnswer] = useState<Answer>(IDLE);
  const [decision, setDecision] = useState<OAuthDecision | null>(null);

  const lookup = usePlatformQuery(
    oauth.lookup,
    ...(requestId === undefined || requestId.trim() === "" ? (["skip"] as const) : [{ requestId }]),
  );

  const step = oauthApproveStep({ requestId, lookup, decision, answer, me });

  const finish = (outcome: "approved" | "denied", clientName: string, redirectUrl: string) => {
    setDecision({ kind: outcome, clientName, redirectUrl });
    window.location.assign(redirectUrl);
  };

  const approve = async (selection: ApprovalSelection): Promise<void> => {
    if (step.kind !== "decide") return;

    const { clientName } = step.request;

    setAnswer({ kind: "approving" });

    try {
      const base = {
        requestId: step.request.requestId,
        scopes: [...selection.scopes],
      };

      const withExpiry =
        selection.expiresInDays === undefined
          ? base
          : { ...base, expiresInDays: selection.expiresInDays };

      const args =
        selection.internet === undefined
          ? withExpiry
          : { ...withExpiry, internet: selection.internet };

      const { redirectUrl } = await oauth.approve(args);

      finish("approved", clientName, redirectUrl);
    } catch (cause) {
      setAnswer({
        kind: "failed",
        message: isFailure(cause, "Expired")
          ? "That request has expired. Start again from your MCP client."
          : describeFailure(cause),
      });
    }
  };

  const deny = async (): Promise<void> => {
    if (step.kind !== "decide") return;

    const { clientName } = step.request;

    setAnswer({ kind: "denying" });

    try {
      const { redirectUrl } = await oauth.deny({ requestId: step.request.requestId });

      finish("denied", clientName, redirectUrl);
    } catch (cause) {
      setAnswer({
        kind: "failed",
        message: isFailure(cause, "Expired")
          ? "That request has expired. Start again from your MCP client."
          : describeFailure(cause),
      });
    }
  };

  return (
    <OAuthApproveView
      step={step}
      grantable={me.scopes.filter(isKeyScope)}
      actions={{
        onApprove: (selection) => void approve(selection),
        onDeny: () => void deny(),
        onRetry: () => {
          if (lookup.status === "error") lookup.retry();
        },
      }}
    />
  );
}
