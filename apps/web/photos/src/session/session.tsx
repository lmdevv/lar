import type { PlatformSdk } from "@lar-media/sdk/promise";
import { usePlatform, usePlatformQuery, usePlatformStatus } from "@lar-media/sdk/react";
import { Spinner } from "@lar-media/ui/components/spinner";
import { sessionAccess, useIdentityRetry } from "@lar-media/ui/lib/session-identity";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { UnreachableScreen } from "@/shell/states";

/** The signed-in person and the session this browser holds for them. */
export type Session = Awaited<ReturnType<PlatformSdk["core"]["auth"]["sessions"]["current"]>>;

/** Where a browser without a household session goes: the account client at the root (ADR 0020). */
const ACCOUNT_PATH = "/";

/** What the server says of the browser's session, and what that lets the page show. */
const useSessionAccess = () => {
  const status = usePlatformStatus();
  const platform = usePlatform();

  const me = usePlatformQuery(
    platform.core.auth.sessions.current,
    ...(status === "signedIn" ? [] : (["skip"] as const)),
  );

  return { me, access: sessionAccess(status, me) };
};

/**
 * The household member's session, for what goes on behind the screens. It stays while the server
 * cannot be asked, until the browser is signed out or in as someone else. Null without one.
 */
export const useLastSession = (): Session | null => {
  const { me, access } = useSessionAccess();
  const [last, setLast] = useState<Session | null>(null);
  let now = last;

  if (access === "signedOut" || access === "guest") now = null;
  else if (access === "household" && me.status === "success") now = me.data;

  if (now !== last) setLast(now);

  return now;
};

/**
 * Renders `children` for a household member on the browser's one session, which the account
 * client at `/` keeps. Everyone else goes there: a signed-out browser signs in, and a guest gets
 * back to their share, since guest links hold no photos.
 */
export function RequireSession({
  children,
}: {
  readonly children: (session: Session) => ReactNode;
}) {
  const { me, access } = useSessionAccess();

  useIdentityRetry(me);

  const leaves = access === "signedOut" || access === "guest";

  useEffect(() => {
    if (leaves) window.location.replace(ACCOUNT_PATH);
  }, [leaves]);

  if (access === "failed" && me.status === "error") return <UnreachableScreen retry={me.retry} />;

  return access === "household" && me.status === "success" ? (
    children(me.data)
  ) : (
    <div aria-busy className="flex min-h-svh items-center justify-center bg-page">
      {/* Shows after a second, since most waits are over by then. */}
      <Spinner
        label="Loading"
        className="size-6 transition-opacity delay-1000 starting:opacity-0"
      />
    </div>
  );
}
