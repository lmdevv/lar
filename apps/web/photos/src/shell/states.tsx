import { Button } from "@lar-media/ui/components/button";
import { CalmState } from "@lar-media/ui/components/calm-state";
import { useReportAppError } from "@lar-media/ui/components/error-reporting";
import { buttonVariants } from "@lar-media/ui/lib/button-variants";
import { describeFailure } from "@lar-media/ui/lib/failure";
import { RouteChunkError } from "@lar-media/ui/lib/stale-build";
import { Link, useRouter } from "@tanstack/react-router";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { useEffect } from "react";
import type { ReactNode } from "react";

function Screen({ children }: { readonly children: ReactNode }) {
  return <main className="flex min-h-[80svh] grow items-center px-4 text-text">{children}</main>;
}

/** The page when the server can't confirm who is signed in; `retry` asks again. */
export function UnreachableScreen({ retry }: { readonly retry: () => void }) {
  return (
    <Screen>
      <CalmState
        title="Can't reach the server"
        actions={<Button onClick={retry}>Try again</Button>}
      />
    </Screen>
  );
}

/**
 * Shown in place of a screen that failed to load or draw. Its error goes to the server's log. A
 * screen whose code is gone, as after the server was updated, offers a reload instead.
 */
export function RouteErrorScreen({ error, reset }: ErrorComponentProps) {
  const router = useRouter();
  const report = useReportAppError();

  useEffect(() => report(error, "route"), [error, report]);

  if (error instanceof RouteChunkError) {
    return (
      <Screen>
        <CalmState
          title="Lar was updated"
          actions={<Button onClick={() => window.location.reload()}>Reload</Button>}
        />
      </Screen>
    );
  }

  return (
    <Screen>
      <CalmState
        title="This screen didn't load"
        description={describeFailure(error)}
        actions={
          <Button
            onClick={() => {
              reset();
              void router.invalidate();
            }}
          >
            Try again
          </Button>
        }
      />
    </Screen>
  );
}

/** Shown for an address that matches no screen. */
export function PageNotFound() {
  return (
    <Screen>
      <CalmState
        title="There's nothing here"
        actions={
          <Link to="/" className={buttonVariants()}>
            Photos
          </Link>
        }
      />
    </Screen>
  );
}

/** The page for a session that may see no photos, as a person's tile on a shared device. */
export function SharedDeviceScreen() {
  return (
    <Screen>
      <CalmState
        title="Photos stay private here"
        description="Open them on a device of your own."
        actions={
          <a href="/" className={buttonVariants()}>
            Lar home
          </a>
        }
      />
    </Screen>
  );
}
