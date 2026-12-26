import { usePlatform, usePlatformQuery } from "@lar-media/sdk/react";
import { Avatar } from "@lar-media/ui/components/avatar";
import { TopBar } from "@lar-media/ui/components/top-bar";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

import mark from "../../../../../brand/lar-photos.svg";

/** The top bar's height in pixels. It stays over the page, so screens start and scroll below it. */
export const TOP_BAR_HEIGHT = 56;

/** The way back to the account client at the root, as the signed-in person. */
function AccountLink() {
  const platform = usePlatform();
  const me = usePlatformQuery(platform.core.auth.sessions.current);

  if (me.status !== "success") return null;

  const name = me.data.displayName ?? me.data.username;

  return (
    <a href="/" aria-label={`${name}: Lar home`} title="Lar home" className="rounded-pill">
      <Avatar name={name} round centered decorative className="bg-surface" />
    </a>
  );
}

/**
 * The top bar around every screen: the app's mark, and the way back to the person's Lar.
 *
 * @param covered - Whether another bar is over the top bar, which then can't be reached.
 */
export function AppShell({
  covered = false,
  children,
}: {
  readonly covered?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-svh flex-col bg-page text-text">
      <div
        inert={covered}
        className="sticky top-0 z-30 bg-page px-3"
        style={{ height: TOP_BAR_HEIGHT }}
      >
        <TopBar
          className="h-full"
          brand={
            <Link to="/" aria-label="Lar Photos" className="rounded-bar">
              <img src={mark} alt="" className="size-8 shrink-0" />
            </Link>
          }
          actions={<AccountLink />}
        />
      </div>
      {children}
    </div>
  );
}
