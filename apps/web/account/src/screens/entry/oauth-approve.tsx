import { OAUTH_MCP_SCOPE } from "@lar-media/contracts/mcp-oauth";
import { Button } from "@lar-media/ui/components/button";
import { Skeleton } from "@lar-media/ui/components/skeleton";
import { Match } from "effect";
import { useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { Muted } from "@/components/admin/parts";
import {
  DEFAULT_KEY_SCOPES,
  PermissionFields,
  expiryDays,
  isKeyScope,
  orderKeyScopes,
} from "@/screens/people/credentials";
import type { Expiry, KeyScope } from "@/screens/people/credentials";

import { ApprovalActions, ApprovalOutcome, isAnswerBusy } from "./device";
import type { Answer } from "./device";

/** Details of a pending MCP OAuth request shown for explicit approval. */
export interface OAuthRequest {
  readonly requestId: string;
  /** Client-supplied name; unverified, shown alongside the verified callback origin. */
  readonly clientName: string;
  readonly redirectUri: string;
  readonly redirectOrigin: string;
  readonly resource: string;
  readonly requestedScopes: ReadonlyArray<string>;
}

/** Each step of the MCP OAuth approval page. */
export type OAuthApproveStep =
  | { readonly kind: "checking" }
  | { readonly kind: "unreachable"; readonly message: string }
  | { readonly kind: "invalid"; readonly title: string; readonly message: string }
  | {
      readonly kind: "decide";
      readonly request: OAuthRequest;
      readonly username: string;
      readonly answer: Answer;
    }
  | {
      readonly kind: "returning";
      readonly outcome: "approved" | "denied";
      readonly clientName: string;
      readonly redirectUrl: string;
    };

/** User choices submitted when explicitly approving an OAuth connection. */
export interface ApprovalSelection {
  readonly scopes: ReadonlyArray<KeyScope>;
  readonly expiresInDays?: number;
}

/** Callbacks for the OAuth approval view. */
export interface OAuthApproveActions {
  readonly onApprove: (selection: ApprovalSelection) => void;
  readonly onDeny: () => void;
  readonly onRetry: () => void;
}

/**
 * Initial scopes checked on the approval form: any Lar scopes the client explicitly requested
 * intersected with `grantable`, else the default browse-and-play scopes intersected with `grantable`.
 */
export const initialApprovedScopes = (
  requestedScopes: ReadonlyArray<string>,
  grantable: ReadonlyArray<KeyScope>,
): ReadonlyArray<KeyScope> => {
  const requestedLar = requestedScopes.filter(isKeyScope).filter((s) => grantable.includes(s));

  if (requestedLar.length > 0) return requestedLar;

  const defaults = DEFAULT_KEY_SCOPES.filter((s) => grantable.includes(s));

  return defaults.length > 0 ? defaults : grantable.slice(0, 1);
};

/** The body of the Approve MCP access page for `step`, under its header. */
export function OAuthApproveView({
  step,
  grantable,
  actions,
}: {
  readonly step: OAuthApproveStep;
  readonly grantable: ReadonlyArray<KeyScope>;
  readonly actions: OAuthApproveActions;
}) {
  return Match.value(step).pipe(
    Match.discriminatorsExhaustive("kind")({
      checking: () => (
        <div role="status" aria-label="Checking request" className="flex max-w-140 flex-col gap-6">
          <div aria-hidden className="flex flex-col gap-2">
            <Skeleton className="h-7 w-72 max-w-full rounded-bar" />
            <Skeleton className="h-4 w-96 max-w-full rounded-bar" />
          </div>
          <div
            aria-hidden
            className="flex flex-col divide-y divide-hairline rounded-control border border-hairline bg-surface-raised px-4"
          >
            {[0, 1, 2].map((row) => (
              <div key={row} className="flex min-h-10 items-center gap-4 py-1.5">
                <Skeleton className="h-4 w-20 shrink-0 rounded-bar" />
                <Skeleton className="h-4 w-48 max-w-full rounded-bar" />
              </div>
            ))}
          </div>
          <div aria-hidden className="flex gap-3">
            <Skeleton className="h-11 w-24 rounded-control" />
            <Skeleton className="h-11 w-28 rounded-control" />
          </div>
        </div>
      ),
      unreachable: ({ message }) => (
        <ApprovalOutcome title="Can't check that request." line={message}>
          <Button size="lg" onClick={actions.onRetry}>
            Try again
          </Button>
        </ApprovalOutcome>
      ),
      invalid: ({ title, message }) => <ApprovalOutcome title={title} line={message} />,
      decide: ({ request, username, answer }) => (
        <Decide
          key={request.requestId}
          request={request}
          username={username}
          grantable={grantable}
          answer={answer}
          actions={actions}
        />
      ),
      returning: ({ outcome, clientName, redirectUrl }) => (
        <ApprovalOutcome
          title={
            outcome === "approved"
              ? `Returning to ${clientName}.`
              : `Denied access for ${clientName}.`
          }
          line="Your browser is returning to the application. You can revoke connections anytime under API keys."
        >
          <a
            href={redirectUrl}
            className="text-label/label font-medium text-text underline underline-offset-4"
          >
            Continue to {clientName}
          </a>
        </ApprovalOutcome>
      ),
    }),
  );
}

function Row({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="flex min-h-10 items-baseline gap-4 py-1.5">
      <dt className="w-28 shrink-0 text-label/label text-text-muted">{label}</dt>
      <dd className="min-w-0 flex-1 text-body/body break-words text-text">{children}</dd>
    </div>
  );
}

function Decide({
  request,
  username,
  grantable,
  answer,
  actions,
}: {
  readonly request: OAuthRequest;
  readonly username: string;
  readonly grantable: ReadonlyArray<KeyScope>;
  readonly answer: Answer;
  readonly actions: OAuthApproveActions;
}) {
  const requested = request.requestedScopes.filter((scope) => scope !== OAUTH_MCP_SCOPE);

  const offered = orderKeyScopes(grantable).filter(
    (scope) => requested.length === 0 || requested.includes(scope),
  );

  const [scopes, setScopes] = useState<ReadonlyArray<KeyScope>>(() =>
    initialApprovedScopes(request.requestedScopes, offered),
  );

  const [expiry, setExpiry] = useState<Expiry>("90");
  const busy = isAnswerBusy(answer);
  const chosen = scopes.filter((scope) => offered.includes(scope));

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();

    if (busy || chosen.length === 0) return;

    const expiresInDays = expiryDays(expiry);

    actions.onApprove(
      expiresInDays === undefined ? { scopes: chosen } : { scopes: chosen, expiresInDays },
    );
  };

  return (
    <form onSubmit={submit} className="flex max-w-140 flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h2 className="text-heading/heading font-bold text-text">
          {request.clientName} wants MCP access as {username}.
        </h2>
        <Muted>
          The application name is self-reported and unverified. Check the callback address below
          before approving.
        </Muted>
      </div>

      <dl className="flex flex-col divide-y divide-hairline rounded-control border border-hairline bg-surface-raised px-4">
        <Row label="Account">{username}</Row>
        <Row label="Callback">
          <span className="font-mono text-label/label">{request.redirectOrigin}</span>
          <div className="font-mono text-caption/caption break-all text-text-muted">
            {request.redirectUri}
          </div>
        </Row>
        <Row label="Destination">
          <span className="font-mono text-label/label break-all">{request.resource}</span>
        </Row>
      </dl>

      <PermissionFields
        legend="Tool permissions"
        offered={offered}
        empty="Your account cannot grant the requested permissions."
        scopes={scopes}
        expiry={expiry}
        disabled={busy}
        onScopesChange={setScopes}
        onExpiryChange={setExpiry}
      />

      <Muted>
        Connections also expire after 30 days without a token refresh. You can revoke access under
        API keys.
      </Muted>

      <ApprovalActions answer={answer} canApprove={chosen.length > 0} onDeny={actions.onDeny} />
    </form>
  );
}
