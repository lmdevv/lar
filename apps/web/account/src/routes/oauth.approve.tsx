import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { describeFailure, isFailure } from "@lar-media/ui/lib/failure";
import { createFileRoute } from "@tanstack/react-router";
import { Schema } from "effect";
import { useState } from "react";

import { PageHeader } from "@/components/page-header";
import { SettingsFrame } from "@/components/shell";
import { OAuthApproveView } from "@/screens/entry/oauth-approve";
import type { ApprovalSelection } from "@/screens/entry/oauth-approve";
import { oauthApproveStep } from "@/screens/entry/oauth-approve-step";
import type { OAuthAnswer } from "@/screens/entry/oauth-approve-step";
import { isKeyScope } from "@/screens/people/credentials";
import { useMe } from "@/session/me";

const OAuthApproveSearch = Schema.Struct({ request: Schema.optionalKey(Schema.String) });

export const Route = createFileRoute("/oauth/approve")({
  staticData: { need: "account" },
  validateSearch: Schema.toStandardSchemaV1(OAuthApproveSearch),
  head: () => ({ meta: [{ title: "Approve MCP access · Lar" }] }),
  component: OAuthApprovePage,
});

const IDLE: OAuthAnswer = { kind: "idle" };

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
  const [answer, setAnswer] = useState<OAuthAnswer>(IDLE);
  const trimmed = requestId?.trim() ?? "";

  const lookup = usePlatformQuery(
    oauth.lookup,
    ...(trimmed === "" ? (["skip"] as const) : [{ requestId: trimmed }]),
  );

  const step = oauthApproveStep({ requestId: trimmed, lookup, answer, username: me.username });

  const decide = async (
    outcome: "approved" | "denied",
    run: (id: string) => Promise<{ readonly redirectUrl: string }>,
  ): Promise<void> => {
    if (step.kind !== "decide") return;

    const { requestId: id, clientName } = step.request;

    setAnswer({ kind: outcome === "approved" ? "approving" : "denying" });

    try {
      const { redirectUrl } = await run(id);

      setAnswer({ kind: "returning", outcome, clientName, redirectUrl });
      window.location.assign(redirectUrl);
    } catch (cause) {
      setAnswer({
        kind: "failed",
        message: isFailure(cause, "Expired")
          ? "That request has expired. Start again from your MCP client."
          : describeFailure(cause),
      });
    }
  };

  const approve = (selection: ApprovalSelection): void => {
    void decide("approved", (id) => {
      const base = { requestId: id, scopes: [...selection.scopes] };

      return oauth.approve(
        selection.expiresInDays === undefined
          ? base
          : { ...base, expiresInDays: selection.expiresInDays },
      );
    });
  };

  return (
    <OAuthApproveView
      step={step}
      grantable={me.scopes.filter(isKeyScope)}
      actions={{
        onApprove: approve,
        onDeny: () => void decide("denied", (id) => oauth.deny({ requestId: id })),
        onRetry: () => {
          if (lookup.status === "error") lookup.retry();
        },
      }}
    />
  );
}
