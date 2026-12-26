import { usePlatform, usePlatformQuery, usePlatformStatus } from "@lar-media/sdk/react";
import { sessionAccess, useIdentityRetry } from "@lar-media/ui/lib/session-identity";
import { useEffect } from "react";
import type { ReactNode } from "react";

import { UnreachableScreen } from "@/shell/states";

/** Where a browser without a household session goes: the account client at the root (ADR 0020). */
const ACCOUNT_PATH = "/";

/**
 * Renders the photos client for a household member on the browser's one session, which the account
 * client at `/` keeps. Everyone else goes there: a signed-out browser signs in, and a guest gets
 * back to their share, since guest links hold no photos.
 */
export function RequireSession({ children }: { readonly children: ReactNode }) {
  const status = usePlatformStatus();
  const platform = usePlatform();

  const me = usePlatformQuery(
    platform.core.auth.sessions.current,
    ...(status === "signedIn" ? [] : (["skip"] as const)),
  );

  useIdentityRetry(me);
  const access = sessionAccess(status, me);
  const leaves = access === "signedOut" || access === "guest";

  useEffect(() => {
    if (leaves) window.location.replace(ACCOUNT_PATH);
  }, [leaves]);

  if (access === "failed" && me.status === "error") return <UnreachableScreen retry={me.retry} />;

  return access === "household" ? children : <div aria-busy className="min-h-svh bg-page" />;
}
