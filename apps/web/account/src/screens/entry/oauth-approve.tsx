import { OAUTH_MCP_SCOPE } from "@lar-media/contracts/mcp-oauth";
import { Button } from "@lar-media/ui/components/button";
import { Checkbox } from "@lar-media/ui/components/checkbox";
import { Spinner } from "@lar-media/ui/components/spinner";
import { Switch } from "@lar-media/ui/components/switch";
import { FieldError } from "@lar-media/ui/components/text-field";
import { Match } from "effect";
import { GlobeIcon } from "lucide-react";
import { useId, useState } from "react";
import type { FormEvent, ReactNode } from "react";

import { Muted, Notice, SelectField } from "@/components/admin/parts";
import {
  DEFAULT_KEY_SCOPES,
  EXPIRY_CHOICES,
  SCOPE_LABELS,
  SCOPE_ORDER,
  isKeyScope,
} from "@/screens/people/credentials";
import type { Expiry, KeyScope } from "@/screens/people/credentials";

/** Details of a pending MCP OAuth request shown for explicit approval. */
export interface PendingOAuth {
  readonly requestId: string;
  /** Client-supplied name; unverified, shown alongside the verified callback origin. */
  readonly clientName: string;
  readonly redirectUri: string;
  readonly redirectOrigin: string;
  readonly resource: string;
  readonly door: "household" | "guest";
  readonly requestedScopes: ReadonlyArray<string>;
  readonly internetAvailable: boolean;
  readonly username: string;
}

/** What an in-flight approve or deny call is doing. */
export type Answer =
  | { readonly kind: "idle" }
  | { readonly kind: "approving" }
  | { readonly kind: "denying" }
  | { readonly kind: "failed"; readonly message: string };

/** Each step of the MCP OAuth approval page. */
export type OAuthApproveStep =
  | { readonly kind: "checking" }
  | { readonly kind: "unreachable"; readonly message: string }
  | { readonly kind: "invalid"; readonly title: string; readonly message: string }
  | { readonly kind: "decide"; readonly request: PendingOAuth; readonly answer: Answer }
  | {
      readonly kind: "returning";
      readonly outcome: "approved" | "denied";
      readonly clientName: string;
      readonly redirectUrl: string;
    };

/** User choices submitted when explicitly approving an OAuth connection. */
export interface ApprovalSelection {
  readonly scopes: ReadonlyArray<KeyScope>;
  readonly expiresInDays?: number | undefined;
  readonly internet?: boolean | undefined;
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
      checking: () => <Spinner className="size-6 text-text" label="Checking request" />,
      unreachable: ({ message }) => (
        <Outcome title="Can't check that request." line={message}>
          <Button size="lg" onClick={actions.onRetry}>
            Try again
          </Button>
        </Outcome>
      ),
      invalid: ({ title, message }) => <Outcome title={title} line={message} />,
      decide: ({ request, answer }) => (
        <Decide
          key={request.requestId}
          request={request}
          grantable={grantable}
          answer={answer}
          actions={actions}
        />
      ),
      returning: ({ outcome, clientName, redirectUrl }) => (
        <Outcome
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
        </Outcome>
      ),
    }),
  );
}

function Outcome({
  title,
  line,
  children,
}: {
  readonly title: string;
  readonly line: string;
  readonly children?: ReactNode;
}) {
  return (
    <section className="flex flex-col items-start gap-6">
      <div className="flex flex-col gap-2">
        <h2 className="text-heading/heading font-bold text-text">{title}</h2>
        <p className="text-body/body text-text-muted">{line}</p>
      </div>
      {children}
    </section>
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
  grantable,
  answer,
  actions,
}: {
  readonly request: PendingOAuth;
  readonly grantable: ReadonlyArray<KeyScope>;
  readonly answer: Answer;
  readonly actions: OAuthApproveActions;
}) {
  const internetId = useId();
  const requested = request.requestedScopes.filter((scope) => scope !== OAUTH_MCP_SCOPE);

  const offered = SCOPE_ORDER.filter(isKeyScope).filter(
    (scope) => grantable.includes(scope) && (requested.length === 0 || requested.includes(scope)),
  );

  const [scopes, setScopes] = useState<ReadonlyArray<KeyScope>>(() =>
    initialApprovedScopes(request.requestedScopes, offered),
  );

  const [expiry, setExpiry] = useState<Expiry>("90");
  const [internet, setInternet] = useState(false);

  const busy = answer.kind === "approving" || answer.kind === "denying";
  const chosen = scopes.filter((scope) => offered.includes(scope));
  const needsInternet = request.door === "guest";

  const canApprove =
    !busy && chosen.length > 0 && (!needsInternet || (request.internetAvailable && internet));

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();

    if (!canApprove) return;

    actions.onApprove({
      scopes: chosen,
      expiresInDays: expiry === "never" ? undefined : Number(expiry),
      internet: needsInternet ? internet : undefined,
    });
  };

  return (
    <form onSubmit={submit} className="flex max-w-140 flex-col gap-6">
      <div className="flex flex-col gap-2">
        <h2 className="text-heading/heading font-bold text-text">
          {request.clientName} wants MCP access as {request.username}.
        </h2>
        <Muted>
          The application name is self-reported and unverified. Check the callback address below
          before approving.
        </Muted>
      </div>

      <dl className="flex flex-col">
        <Row label="Account">{request.username}</Row>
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

      <fieldset className="flex flex-col">
        <legend className="pb-1 font-sans text-label/label font-medium text-text-muted">
          Tool permissions
        </legend>
        {offered.length === 0 ? (
          <Notice>Your account cannot grant the requested permissions.</Notice>
        ) : null}
        {offered.map((scope) => (
          <label key={scope} className="flex h-10 cursor-pointer items-center gap-3">
            <Checkbox
              checked={scopes.includes(scope)}
              disabled={busy}
              onCheckedChange={(on) =>
                setScopes(
                  on
                    ? [...scopes.filter((each) => each !== scope), scope]
                    : scopes.filter((each) => each !== scope),
                )
              }
            />
            <span className="font-sans text-label/label text-text">{SCOPE_LABELS[scope]}</span>
          </label>
        ))}
      </fieldset>

      <SelectField
        label="Expires after"
        value={expiry}
        options={EXPIRY_CHOICES}
        onChange={setExpiry}
      />

      <Muted>
        Connections also expire after 30 days without a token refresh. You can revoke access under
        API keys.
      </Muted>

      {needsInternet ? (
        request.internetAvailable ? (
          <div className="flex h-10 items-center justify-between gap-4">
            <label
              htmlFor={internetId}
              className="flex items-center gap-3 font-sans text-label/label text-text"
            >
              <GlobeIcon className="size-4 text-text-muted" strokeWidth={2} aria-hidden />
              Allow from the internet
            </label>
            <Switch
              id={internetId}
              checked={internet}
              disabled={busy}
              onCheckedChange={setInternet}
            />
          </div>
        ) : (
          <Notice>Agents from the internet are currently turned off by an admin.</Notice>
        )
      ) : null}

      <div className="flex flex-col gap-3">
        <div className="flex gap-3">
          <Button
            type="button"
            variant="ghost"
            size="lg"
            className="flex-1 sm:flex-none"
            disabled={busy}
            onClick={actions.onDeny}
          >
            Deny
          </Button>
          <Button type="submit" size="lg" className="flex-1 sm:flex-none" disabled={!canApprove}>
            Approve
          </Button>
        </div>
        {answer.kind === "failed" ? <FieldError>{answer.message}</FieldError> : null}
      </div>
    </form>
  );
}
