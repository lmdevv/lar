import { usePlatform, usePlatformQuery, usePlatformStatus } from "@lar-media/sdk/react";
import { sessionAccess, useIdentityRetry } from "@lar-media/ui/lib/session-identity";
import { useRouterState, Navigate } from "@tanstack/react-router";
import { useEffect } from "react";
import type { ReactNode } from "react";

import { BlankPage } from "./redirect";
import { HeldSettings } from "./held-settings";
import { UnreachableScreen } from "./unreachable";
import { CurrentSessionProvider } from "@/together/current-session";

export function MoviesAccess({ children }: { readonly children: ReactNode }) {
  const guest = useRouterState({
    select: (state) => state.matches.some((match) => match.routeId === "/guest"),
  });

  return guest ? children : <Household>{children}</Household>;
}

function Household({ children }: { readonly children: ReactNode }) {
  const status = usePlatformStatus();
  const platform = usePlatform();

  const me = usePlatformQuery(
    platform.core.auth.sessions.current,
    ...(status === "signedIn" ? [] : (["skip"] as const)),
  );

  useIdentityRetry(me);
  const access = sessionAccess(status, me);

  useEffect(() => {
    if (status === "signedOut") window.location.replace("/");
  }, [status]);

  if (access === "loading" || access === "signedOut") return <BlankPage />;

  if (me.status === "error") return <UnreachableScreen retry={me.retry} />;

  if (access === "guest") return <Navigate to="/guest" replace />;

  return (
    <>
      <HeldSettings />
      <CurrentSessionProvider>{children}</CurrentSessionProvider>
    </>
  );
}
