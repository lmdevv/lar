import { Button, buttonClassName } from "@/components/ui/button";
import { useReportAppError } from "@lar-media/ui/components/error-reporting";
import { RouteChunkError } from "@lar-media/ui/lib/stale-build";
import { Link } from "@tanstack/react-router";
import type { ErrorComponentProps, LinkProps } from "@tanstack/react-router";
import { useEffect } from "react";
import type { ReactNode } from "react";

import { describeFailure, isNotFoundFailure, isSignedOutFailure, useAction } from "@/lib/action";
import { useSignOut } from "@/session/session";

/** Where a missing-item screen sends the user instead. */
interface BackLink {
  readonly to: NonNullable<LinkProps["to"]>;
  readonly label: string;
}

function ScreenMessage({
  title,
  description,
  action,
}: {
  readonly title: string;
  readonly description: string;
  readonly action: ReactNode;
}) {
  return (
    <div className="flex min-h-dvh-message flex-col items-start justify-center gap-3 px-6 lg:px-12">
      <h1 className="font-sans text-xl/xl font-heavy tracking-tight text-text">{title}</h1>
      <p className="max-w-dialog font-sans text-md/md text-text-muted">{description}</p>
      {action}
    </div>
  );
}

function BackButton({ back }: { readonly back: BackLink }) {
  return (
    <Link to={back.to} className={buttonClassName({ variant: "solid" })}>
      {back.label}
    </Link>
  );
}

/**
 * Shown in place of a screen whose data failed to load. Under `/_app` it renders inside the
 * shell, so the sidebar and the player (and its audio) stay.
 */
export function RouteError({ error, reset }: ErrorComponentProps) {
  if (error instanceof RouteChunkError) {
    return (
      <ScreenMessage
        title="This screen didn't load"
        description="Reload to get the latest version of Lar Music."
        action={
          <Button variant="solid" onClick={() => window.location.reload()}>
            Reload
          </Button>
        }
      />
    );
  }

  if (error instanceof Error && isSignedOutFailure(error)) {
    return <SignedOut message={describeFailure(error)} />;
  }

  return (
    <ScreenMessage
      title="This screen didn't load"
      description={describeFailure(error)}
      action={
        <Button variant="solid" onClick={reset}>
          Try again
        </Button>
      }
    />
  );
}

function SignedOut({ message }: { readonly message: string }) {
  const signOut = useSignOut();
  const [leave, leaving] = useAction(signOut);

  return (
    <ScreenMessage
      title="You're signed out"
      description={message}
      action={
        <Button variant="solid" pending={leaving} onClick={() => void leave()}>
          Sign in again
        </Button>
      }
    />
  );
}

/** Shown for a URL that matches no screen; signed in, `/_app/$` shows it inside the shell. */
export function PageNotFound() {
  return (
    <ScreenMessage
      title="There's nothing here"
      description="This link doesn't open anything in Lar Music. It may be mistyped."
      action={<BackButton back={{ to: "/", label: "Go to Home" }} />}
    />
  );
}

/** What a detail screen says when its item is gone, and where it sends the user. */
export interface MissingCopy {
  /** Shown when the server reports the item missing: deleted elsewhere, or a stale link. */
  readonly title: string;
  readonly description: string;
  readonly back: BackLink;
}

/**
 * A detail route's error screen: the "gone" state with a way back when the server reports the item
 * missing (deleted elsewhere, or a stale link), and {@link RouteError} for anything else, which
 * goes to the server's log.
 */
export function DetailError({
  copy,
  ...props
}: ErrorComponentProps & { readonly copy: MissingCopy }) {
  const missing = props.error instanceof Error && isNotFoundFailure(props.error);
  const report = useReportAppError();

  useEffect(() => {
    if (!missing) report(props.error, "route");
  }, [missing, props.error, report]);

  if (!missing) return <RouteError {...props} />;

  return (
    <ScreenMessage
      title={copy.title}
      description={copy.description}
      action={<BackButton back={copy.back} />}
    />
  );
}
