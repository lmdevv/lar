import { Redacted } from "effect";
import { useId } from "react";
import type { ComponentProps, ComponentType, ReactNode } from "react";

import { useGuestLinks } from "@lar-media/ui/lib/use-guest-links";
import type { GuestLinksModel } from "@lar-media/ui/lib/use-guest-links";
import type { GuestTarget } from "@lar-media/sdk/react/guest-links";

/** Actions use each app's button styles. */
export type GuestLinkButtonProps = ComponentProps<"button"> & {
  readonly tone: "primary" | "secondary" | "danger";
};

type GuestLinkInputProps = Pick<
  ComponentProps<"input">,
  | "id"
  | "type"
  | "min"
  | "max"
  | "step"
  | "required"
  | "value"
  | "onChange"
  | "readOnly"
  | "onFocus"
>;

interface GuestLinksFormProps {
  readonly target: GuestTarget;
  readonly Button: ComponentType<GuestLinkButtonProps>;
  readonly Input: ComponentType<GuestLinkInputProps>;
  readonly children: (form: ReactNode, pending: boolean) => ReactNode;
}

/** Keeps each target's form separate and passes pending create or revoke state to its dialog. */
export function GuestLinksForm(props: GuestLinksFormProps) {
  return <GuestLinksSession key={JSON.stringify(props.target)} {...props} />;
}

function GuestLinksSession({ target, Button, Input, children }: GuestLinksFormProps) {
  const model = useGuestLinks(target);

  return children(<GuestLinksFields model={model} Button={Button} Input={Input} />, model.pending);
}

/** Fields use each app's controls and never recover a secret from list metadata. */
export function GuestLinksFields({
  model,
  Button,
  Input,
}: {
  readonly model: GuestLinksModel;
  readonly Button: ComponentType<GuestLinkButtonProps>;
  readonly Input: ComponentType<GuestLinkInputProps>;
}) {
  const { list } = model;
  const rows = list.status === "ready" ? list.rows : [];
  const next = list.status === "ready" ? list.next : null;
  const loading = list.status === "loading" || next?.kind === "loading";
  const failure = list.status === "failed" ? list : next?.kind === "failed" ? next : null;
  const expiryId = useId();
  const createdId = useId();

  return (
    <div className="flex flex-col gap-6">
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void model.create();
        }}
      >
        <label htmlFor={expiryId} className="flex flex-col gap-2">
          <span>Expires in days</span>
          <Input
            id={expiryId}
            type="number"
            min={1}
            max={30}
            step={1}
            required
            value={model.expiry}
            onChange={(event) => model.setExpiry(event.target.value)}
          />
        </label>
        <div>
          <Button
            tone="primary"
            type="submit"
            disabled={model.pending || model.made || model.days === null}
          >
            Create link
          </Button>
        </div>
      </form>
      {model.created === null ? null : (
        <div className="flex flex-col gap-2">
          <label htmlFor={createdId} className="flex flex-col gap-2">
            <span>New guest link</span>
            <Input
              id={createdId}
              data-sensitive="guest-link"
              readOnly
              value={Redacted.value(model.created)}
              onFocus={(event) => event.target.select()}
            />
          </label>
          <p className="text-text-muted">This link cannot be shown again.</p>
          <div>
            <Button tone="secondary" type="button" onClick={() => void model.copy()}>
              {model.copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      )}
      <section aria-label="Your guest links" className="flex flex-col gap-3">
        <h3 className="font-semibold">Your guest links</h3>
        {rows.length === 0 && !loading && failure === null ? (
          <p className="text-text-muted">No guest links yet.</p>
        ) : null}
        {rows.length > 0 ? (
          <ul className="flex flex-col divide-y divide-border">
            {rows.map((row) => (
              <li
                key={row.linkId}
                className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
              >
                <div>
                  <span className="capitalize">{row.state}</span>
                  <p className="text-text-muted">
                    Expires {new Date(row.expiresAt).toLocaleString()}
                  </p>
                </div>
                {row.state === "open" ? (
                  <Button
                    tone="danger"
                    type="button"
                    disabled={model.pending}
                    onClick={() => void model.revoke(row.linkId)}
                  >
                    Revoke
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}
        {next?.kind === "more" ? (
          <div>
            <Button tone="secondary" type="button" onClick={next.load}>
              Show more
            </Button>
          </div>
        ) : null}
        {loading ? (
          <div className="flex flex-col divide-y divide-border">
            <output className="sr-only">Loading links…</output>
            {[0, 1].map((item) => (
              <div
                key={item}
                aria-hidden
                className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
              >
                <div className="flex flex-col gap-2">
                  <div className="h-4 w-16 animate-pulse rounded-pill bg-muted" />
                  <div className="h-3 w-40 animate-pulse rounded-pill bg-muted" />
                </div>
                <div className="h-8 w-16 animate-pulse rounded-pill bg-muted" />
              </div>
            ))}
          </div>
        ) : null}
        {failure === null ? null : (
          <div role="alert">
            <p>{failure.message}</p>
            <Button tone="secondary" type="button" onClick={failure.retry}>
              Try again
            </Button>
          </div>
        )}
      </section>
    </div>
  );
}
